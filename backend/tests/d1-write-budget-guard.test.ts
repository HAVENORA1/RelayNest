import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index';
import { createContainer } from '../src/container';
import { EncryptionService } from '../src/services/encryption.service';
import { InMemoryIpLimiter } from '../src/services/rate-limit.service';
import {
  computeGatewayWorstCaseReservation,
  estimatePhysicalWritesForStatement,
  isReadOnlySql,
} from '../src/utils/d1-write-accounting';
import { TrackedD1Database } from '../src/utils/tracked-d1';
import { generatePrefixedKey, sha256Hex } from '../src/utils/crypto';
import { utcDateString } from '../src/utils/time';
import { MockFetchController, jsonResponse, sseResponse } from './helpers/mock-fetch';
import { createTestEnv } from './helpers/test-env';

describe('D1 Daily Write Budget Guard — Reservation Lifecycle, SSE Leases, Crash Recovery & Accounting', () => {
  const mockFetch = new MockFetchController();

  beforeEach(() => {
    mockFetch.install();
    mockFetch.reset();
  });

  afterEach(() => {
    mockFetch.restore();
  });

  async function seedGuardedGateway(options?: {
    dailyLimit?: number;
    numProviders?: number;
    maxTotalAttempts?: number;
  }) {
    const bundle = await createTestEnv();
    const enc = new EncryptionService(bundle.env);
    const now = Date.now();
    const dailyLimit = options?.dailyLimit ?? 100_000;
    const numProviders = options?.numProviders ?? 3;
    const maxAttempts = options?.maxTotalAttempts ?? 3;

    await bundle.db
      .prepare("UPDATE settings SET value_json = 'true' WHERE key = 'security.d1_write_guard_enabled'")
      .run();
    await bundle.db
      .prepare(`UPDATE settings SET value_json = ? WHERE key = 'plan.d1'`)
      .bind(JSON.stringify({ name: 'Free', rows_written_per_day: dailyLimit, verified: false }))
      .run();
    await bundle.db
      .prepare('UPDATE routing_policies SET max_total_attempts = ? WHERE is_active = 1')
      .bind(maxAttempts)
      .run();

    const gwKey = generatePrefixedKey('rn_');
    await bundle.db
      .prepare(
        `INSERT INTO gateway_clients (id, label, key_hash, key_prefix, key_last4, enabled, rate_limit_per_min, created_at)
         VALUES ('c_guard', 'guard-client', ?, ?, ?, 1, 500, ?)`,
      )
      .bind(await sha256Hex(gwKey), gwKey.slice(0, 7), gwKey.slice(-4), now)
      .run();

    await bundle.db
      .prepare(
        `INSERT INTO fallback_groups (id, public_id, display_name, required_capabilities_json, enabled, created_at, updated_at)
         VALUES ('g1', 'fast-free', 'Fast Free', '{"text_chat":true}', 1, ?, ?)`,
      )
      .bind(now, now)
      .run();

    for (let i = 1; i <= numProviders; i++) {
      const pid = `p${i}`;
      const cid = `cred_${i}`;
      const mid = `m${i}`;
      await bundle.db
        .prepare(
          `INSERT INTO providers (id, name, base_url, adapter_type, auth_type, priority, timeout_ms, fallback_enabled, created_at, updated_at)
           VALUES (?, ?, ?, 'openai_compatible', 'bearer', ?, 5000, 1, ?, ?)`,
        )
        .bind(pid, `Prov${i}`, `https://api${i}.example.com/v1`, i * 10, now, now)
        .run();

      const aid = `acct_${i}`;
      await bundle.db
        .prepare(
          `INSERT INTO accounts (id, provider_id, label, priority, enabled, health_status, created_at, updated_at)
           VALUES (?, ?, 'Default', 100, 1, 'healthy', ?, ?)`,
        )
        .bind(aid, pid, now, now)
        .run();

      const ct = await enc.encryptCredential(`sk_secret_${i}`, pid, cid);
      await bundle.db
        .prepare(
          `INSERT INTO credentials (id, provider_id, account_id, label, encrypted_secret, encryption_key_version, key_fingerprint, enabled, health_status, created_at, updated_at)
           VALUES (?, ?, ?, 'k', ?, 1, ?, 1, 'healthy', ?, ?)`,
        )
        .bind(cid, pid, aid, ct.ciphertext, ct.fingerprint, now, now)
        .run();

      await bundle.db
        .prepare(
          `INSERT INTO models (id, provider_id, group_id, upstream_model_id, display_name, cost_class, enabled, capabilities_json, created_at, updated_at)
           VALUES (?, ?, 'g1', ?, 'Model', 'free', 1, '{"text_chat":true,"streaming":true,"params":{}}', ?, ?)`,
        )
        .bind(mid, pid, `model-${i}`, now, now)
        .run();
    }

    return { bundle, gwKey };
  }

  it('models physical index B-tree write amplification across all tables and separates metrics cleanly', () => {
    // 1. usage_events INSERT = 1 table + 1 PK + 6 secondary (w/ idx_usage_events_account_time) = 8 physical writes
    expect(
      estimatePhysicalWritesForStatement({
        sql: "INSERT INTO usage_events (id, request_id, attempt_no, client_id, provider_id, account_id, credential_id, model_group_public_id, model_upstream_id, status, created_at) VALUES ('u1','r1',1,'c','p','a','k','g','m','success',1)",
        changes: 1,
        metaRowsWritten: 1, // mock SQLite reports logical changes = 1
      }),
    ).toBe(8);
    expect(
      estimatePhysicalWritesForStatement({
        sql: "INSERT INTO usage_events (id) VALUES ('u1')",
        changes: 1,
        accountsSchemaActive: false,
      }),
    ).toBe(7);

    // 2. usage_daily & rate_limit_windows warm vs cold
    expect(
      estimatePhysicalWritesForStatement({
        sql: "INSERT INTO rate_limit_windows (scope, window_start, expires_at, count, updated_at) VALUES ('gw:1',1,2,1,1) ON CONFLICT(scope, window_start) DO UPDATE SET count = count + 1, updated_at = excluded.updated_at RETURNING count",
        changes: 1,
        metaRowsWritten: 1,
        returningFirstRow: { count: 1 }, // cold insert
      }),
    ).toBe(3);
    expect(
      estimatePhysicalWritesForStatement({
        sql: "INSERT INTO rate_limit_windows (scope, window_start, expires_at, count, updated_at) VALUES ('gw:1',1,2,1,1) ON CONFLICT(scope, window_start) DO UPDATE SET count = count + 1, updated_at = excluded.updated_at RETURNING count",
        changes: 1,
        metaRowsWritten: 1,
        returningFirstRow: { count: 2 }, // warm increment
      }),
    ).toBe(1);

    // 3. gateway_requests(4), alert_events(4), quota_snapshots(4 w/ accounts, 3 legacy), model_account_eligibility(3), rotation_state(2), d1_write_budget_daily(1 warm)
    expect(estimatePhysicalWritesForStatement({ sql: 'INSERT INTO gateway_requests (id) VALUES (?)', changes: 1 })).toBe(4);
    expect(estimatePhysicalWritesForStatement({ sql: 'INSERT INTO alert_events (id) VALUES (?)', changes: 1 })).toBe(4);
    expect(estimatePhysicalWritesForStatement({ sql: 'INSERT INTO quota_snapshots (id) VALUES (?)', changes: 1 })).toBe(4);
    expect(estimatePhysicalWritesForStatement({ sql: 'INSERT INTO model_account_eligibility (model_id, account_id, created_at) VALUES (?, ?, ?)', changes: 1 })).toBe(3);
    expect(estimatePhysicalWritesForStatement({ sql: 'INSERT INTO rotation_state (scope) VALUES (?)', changes: 1 })).toBe(2);
    expect(estimatePhysicalWritesForStatement({ sql: 'UPDATE d1_write_budget_daily SET reserved_writes = 0, updated_at = 1 WHERE utc_date = ?', changes: 1 })).toBe(1);

    // 4. UPDATE index-selective behavior on credentials, accounts, providers, gateway_clients
    expect(
      estimatePhysicalWritesForStatement({
        sql: "UPDATE credentials SET health_status = 'healthy', consecutive_failures = 0, updated_at = 1 WHERE id = 'k'",
        changes: 1,
      }),
    ).toBe(1);
    expect(
      estimatePhysicalWritesForStatement({
        sql: "UPDATE credentials SET health_status = 'cooldown', cooldown_until = 99, updated_at = 1 WHERE id = 'k'",
        changes: 1,
      }),
    ).toBe(2);
    expect(
      estimatePhysicalWritesForStatement({
        sql: 'UPDATE accounts SET last_used_at = 1, updated_at = 1 WHERE id = ?',
        changes: 1,
      }),
    ).toBe(1);
    expect(
      estimatePhysicalWritesForStatement({
        sql: 'UPDATE accounts SET circuit_open_until = 99, half_open_probe_expires_at = NULL WHERE id = ?',
        changes: 1,
      }),
    ).toBe(2);
    expect(
      estimatePhysicalWritesForStatement({
        sql: "UPDATE providers SET health_status = 'degraded', consecutive_failures = 1, updated_at = 1 WHERE id = 'p1'",
        changes: 1,
      }),
    ).toBe(1);
    expect(
      estimatePhysicalWritesForStatement({
        sql: 'UPDATE gateway_clients SET last_used_at = 1 WHERE id = ?',
        changes: 1,
      }),
    ).toBe(1);

    // 5. Higher runtime Cloudflare meta.rows_written is always honored via max()
    expect(
      estimatePhysicalWritesForStatement({
        sql: 'UPDATE providers SET health_status = ? WHERE id = ?',
        changes: 1,
        metaRowsWritten: 5,
      }),
    ).toBe(5);

    // 6. Reservation bounds strictly cover ledger + worst-case request writes
    const boundN1 = computeGatewayWorstCaseReservation({
      maxAttempts: 1,
      stage: 0,
      isStreaming: false,
      streamMaxDurationMs: 600_000,
      heartbeatIntervalMs: 60_000,
    });
    const boundN5 = computeGatewayWorstCaseReservation({
      maxAttempts: 5,
      stage: 0,
      isStreaming: false,
      streamMaxDurationMs: 600_000,
      heartbeatIntervalMs: 60_000,
    });
    expect(boundN1).toBe(60); // 13 env + 38 winAttemptMax + 9 ledger
    expect(boundN5).toBe(168); // 13 env + 4*27 + 38 winAttemptMax + 9 ledger
    expect(
      computeGatewayWorstCaseReservation({
        maxAttempts: 1,
        stage: 98,
        isStreaming: true,
        streamMaxDurationMs: 600_000,
        heartbeatIntervalMs: 60_000,
      }),
    ).toBe(37); // 6 RL + 22 streamHb + 9 ledger
  });

  it('A & B: handles normal reservation/reconciliation and multiple concurrent requests cleanly', async () => {
    const { bundle, gwKey } = await seedGuardedGateway({ dailyLimit: 50_000, numProviders: 1, maxTotalAttempts: 1 });
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });

    mockFetch.setDefault(() =>
      jsonResponse({
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }),
    );

    // A: Single normal request
    const res1 = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'hello' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(res1.status).toBe(200);

    const today = utcDateString(Date.now());
    const dailyAfterOne = await bundle.db
      .prepare('SELECT reserved_writes, observed_writes, estimated_writes FROM d1_write_budget_daily WHERE utc_date = ?')
      .bind(today)
      .first<{ reserved_writes: number; observed_writes: number; estimated_writes: number }>();
    expect(dailyAfterOne).not.toBeNull();
    expect(dailyAfterOne!.reserved_writes).toBe(0);
    // Physical estimate must be strictly larger than logical changes because of PK+secondary indexes!
    expect(dailyAfterOne!.estimated_writes).toBeGreaterThan(dailyAfterOne!.observed_writes);

    const rsvRows = await bundle.db
      .prepare('SELECT status, closed_at FROM d1_write_reservations')
      .all<{ status: string; closed_at: number | null }>();
    expect(rsvRows.results.length).toBe(1);
    expect(rsvRows.results[0]!.status).toBe('reconciled');
    expect(rsvRows.results[0]!.closed_at).not.toBeNull();

    // B: 10 concurrent requests
    const beforeEst = dailyAfterOne!.estimated_writes;
    const concurrent = await Promise.all(
      Array.from({ length: 10 }, (_v, idx) =>
        app.request(
          '/v1/chat/completions',
          {
            method: 'POST',
            headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: `c${idx}` }] }),
          },
          bundle.env,
          bundle.ctx,
        ),
      ),
    );
    expect(concurrent.every((r) => r.status === 200)).toBe(true);

    const dailyAfterTen = await bundle.db
      .prepare('SELECT reserved_writes, observed_writes, estimated_writes FROM d1_write_budget_daily WHERE utc_date = ?')
      .bind(today)
      .first<{ reserved_writes: number; observed_writes: number; estimated_writes: number }>();
    expect(dailyAfterTen!.reserved_writes).toBe(0);
    expect(dailyAfterTen!.estimated_writes).toBeGreaterThan(beforeEst + 10 * 14);
  });

  it('C & M: retains active long-running SSE stream reservation past initial expiry while recovering only crashed workers', async () => {
    const { bundle, gwKey } = await seedGuardedGateway({ dailyLimit: 50_000, numProviders: 1, maxTotalAttempts: 1 });
    await bundle.db
      .prepare("UPDATE settings SET value_json = '5000' WHERE key = 'gateway.stream_max_duration_ms'")
      .run();
    await bundle.db
      .prepare('UPDATE routing_policies SET request_timeout_ms = 5000 WHERE is_active = 1')
      .run();

    // Configure short heartbeat interval (35ms) and short lease window (90ms) to prove active stream
    // outlives 90ms expiry (running ~260ms total) while recovery runs concurrently mid-stream.
    const app = createApp({
      preAuthLimiter: new InMemoryIpLimiter(500),
      gatewayOptions: {
        heartbeatIntervalMs: 35,
        leaseExtensionMs: 110,
      },
    });

    const waitPromises: Promise<unknown>[] = [];
    const customCtx = {
      waitUntil(p: Promise<unknown>) {
        waitPromises.push(p);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    // Seed one separate abandoned crashed worker reservation in the same UTC day!
    const now = Date.now();
    const today = utcDateString(now);
    const { services } = createContainer(bundle.env);
    await bundle.db
      .prepare(
        `INSERT INTO d1_write_budget_daily (utc_date, reserved_writes, observed_writes, estimated_writes, highest_stage_alert, updated_at)
         VALUES (?, 80, 10, 10, 0, ?)`,
      )
      .bind(today, now - 100_000)
      .run();
    await bundle.db
      .prepare(
        `INSERT INTO d1_write_reservations (id, request_id, utc_date, status, reserved_writes, heartbeats_writes, stage_alert_claimed, is_streaming, expires_at, created_at, updated_at)
         VALUES ('rsv_crashed', 'req_crashed', ?, 'active', 80, 0, 0, 0, ?, ?, ?)`,
      )
      .bind(today, now - 10_000, now - 120_000, now - 120_000)
      .run();

    // Long-running upstream SSE stream (spans ~250ms, well beyond 110ms lease window)
    const enc = new TextEncoder();
    const longSseBody = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(enc.encode('data: {"id":"1","choices":[{"index":0,"delta":{"role":"assistant","content":"chunk1"}}]}\n\n'));
        await new Promise((r) => setTimeout(r, 90));
        controller.enqueue(enc.encode('data: {"id":"1","choices":[{"index":0,"delta":{"content":"chunk2"}}]}\n\n'));
        await new Promise((r) => setTimeout(r, 90));
        controller.enqueue(enc.encode('data: {"id":"1","choices":[{"index":0,"delta":{"content":"chunk3"}}]}\n\n'));
        controller.enqueue(enc.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });
    mockFetch.enqueue(
      () =>
        new Response(longSseBody, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
    );

    const streamRes = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', stream: true, messages: [{ role: 'user', content: 'stream long' }] }),
      },
      bundle.env,
      customCtx,
    );
    expect(streamRes.status).toBe(200);

    // Note: while beginGatewayReservation ran before stream, rsv_crashed was already opportunistically recovered!
    const crashedRowAfterStart = await bundle.db
      .prepare("SELECT status FROM d1_write_reservations WHERE id = 'rsv_crashed'")
      .first<{ status: string }>();
    expect(crashedRowAfterStart?.status).toBe('recovered');

    // Read body fully while verifying active stream reservation stays ACTIVE and never gets prematurely recovered
    const reader = streamRes.body!.getReader();
    let collected = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      collected += new TextDecoder().decode(value);
      // Repeatedly invoke recovery mid-stream -> must recover 0 active stream rows!
      const midRecovery = await services.writeBudget.recoverExpiredReservations(Date.now(), 10);
      expect(midRecovery.recoveredCount).toBe(0);
    }
    expect(collected).toContain('chunk3');
    expect(collected).toContain('[DONE]');

    await Promise.all(waitPromises);

    const streamRsv = await bundle.db
      .prepare("SELECT * FROM d1_write_reservations WHERE id != 'rsv_crashed'")
      .first<Record<string, unknown>>();
    expect(streamRsv?.status).toBe('reconciled');
    expect(Number(streamRsv?.is_streaming)).toBe(1);
    expect(Number(streamRsv?.heartbeats_writes)).toBeGreaterThanOrEqual(4); // at least 2 heartbeats * 2

    const finalDaily = await bundle.db
      .prepare('SELECT reserved_writes, estimated_writes FROM d1_write_budget_daily WHERE utc_date = ?')
      .bind(today)
      .first<{ reserved_writes: number; estimated_writes: number }>();
    expect(finalDaily?.reserved_writes).toBe(0);
    expect(finalDaily?.estimated_writes).toBeGreaterThan(20);
  });

  it('D, E, F & N: recovers abandoned crashed workers safely without undercounting or double counting on duplicate reconciliation/recovery', async () => {
    const { bundle } = await seedGuardedGateway({ dailyLimit: 100_000, numProviders: 2, maxTotalAttempts: 3 });
    const trackedDb = new TrackedD1Database(bundle.db);
    const { repos, services } = createContainer({ ...bundle.env, DB: trackedDb });
    const t0 = 1_765_440_000_000;
    const utcDate = utcDateString(t0);

    // 1. Worker starts reservation and writes 2 usage_events before crashing without reconcile()
    const handle = await services.writeBudget.beginGatewayReservation({
      requestId: 'req_crash_with_usage',
      isStreaming: false,
      maxAttempts: 3,
      overallTimeoutMs: 10_000,
      streamMaxDurationMs: 600_000,
      trackedDb,
      now: t0,
    });
    expect(handle.enabled).toBe(true);
    const initialReserved = handle.reservedWrites;

    // Simulate 1 committed attempt written before Worker terminated unexpectedly
    await bundle.db
      .prepare(
        `INSERT INTO usage_events (id, request_id, attempt_no, client_id, provider_id, credential_id, status, token_source, created_at)
         VALUES ('usg_c1', 'req_crash_with_usage', 1, 'c_guard', 'p1', 'cred_1', 'error', 'unavailable', ?)`,
      )
      .bind(t0 + 100)
      .run();

    // Active before expiry -> recovery leaves it alone
    const preExpiryRecov = await services.writeBudget.recoverExpiredReservations(t0 + 5_000, 10);
    expect(preExpiryRecov.recoveredCount).toBe(0);

    // After lease expires -> recovers ONCE, settling evidence-backed committed writes and releasing excess retries
    const recovRes = await services.writeBudget.recoverExpiredReservations(handle.expiresAt + 1_000, 10);
    expect(recovRes.recoveredCount).toBe(1);
    expect(recovRes.settledWrites).toBeGreaterThanOrEqual(24);
    expect(recovRes.settledWrites).toBeLessThanOrEqual(initialReserved);
    expect(recovRes.releasedWrites).toBe(initialReserved - recovRes.settledWrites);

    const afterRecovDaily = await repos.writeBudget.getDailyStatus(utcDate);
    expect(afterRecovDaily?.reserved_writes).toBe(0);
    const settledBeforeDupes = afterRecovDaily!.estimated_writes;

    // Duplicate recovery attempt -> 0 changes
    const dupRecov = await services.writeBudget.recoverExpiredReservations(handle.expiresAt + 5_000, 10);
    expect(dupRecov.recoveredCount).toBe(0);

    // Late reconcile attempt on already-recovered reservation -> idempotent false, zero double-count
    const lateReconcile = await repos.writeBudget.reconcileReservation({
      reservationId: handle.reservationId,
      utcDate,
      reservedAmount: handle.reservedWrites,
      observedDelta: 50,
      estimatedDelta: 50,
      now: t0 + 99_000,
    });
    expect(lateReconcile).toBe(false);

    const afterDupDaily = await repos.writeBudget.getDailyStatus(utcDate);
    expect(afterDupDaily?.reserved_writes).toBe(0);
    expect(afterDupDaily?.estimated_writes).toBe(settledBeforeDupes);

    // F: Normal reconcile duplicate calls also reconcile strictly once
    const h2 = await services.writeBudget.beginGatewayReservation({
      requestId: 'req_dup_rec',
      isStreaming: false,
      maxAttempts: 1,
      overallTimeoutMs: 10_000,
      streamMaxDurationMs: 600_000,
      trackedDb,
      now: t0 + 100_000,
    });
    const firstRec = await services.writeBudget.reconcile(h2, trackedDb, { now: t0 + 100_050 });
    const afterFirstDaily = await repos.writeBudget.getDailyStatus(utcDate);
    const secondRec = await services.writeBudget.reconcile(h2, trackedDb, { now: t0 + 100_060 });
    const repoDupRec = await repos.writeBudget.reconcileReservation({
      reservationId: h2.reservationId,
      utcDate,
      reservedAmount: h2.reservedWrites,
      observedDelta: 99,
      estimatedDelta: 99,
      now: t0 + 100_070,
    });

    expect(firstRec).toBe(true);
    expect(secondRec).toBe(false);
    expect(repoDupRec).toBe(false);
    const afterSecondDaily = await repos.writeBudget.getDailyStatus(utcDate);
    expect(afterSecondDaily?.reserved_writes).toBe(0);
    expect(afterSecondDaily?.estimated_writes).toBe(afterFirstDaily?.estimated_writes);
  });

  it('G: handles midnight UTC rollover and cross-midnight reconciliation without corrupting either day', async () => {
    const { bundle } = await seedGuardedGateway({ dailyLimit: 100_000, numProviders: 1, maxTotalAttempts: 1 });
    const trackedDb = new TrackedD1Database(bundle.db);
    const { repos, services } = createContainer({ ...bundle.env, DB: trackedDb });

    const beforeMidnight = Date.parse('2026-12-11T23:59:59.500Z');
    const afterMidnight = Date.parse('2026-12-12T00:00:00.500Z');

    // Reserve on Dec 11 right before midnight
    const handle = await services.writeBudget.beginGatewayReservation({
      requestId: 'req_midnight_cross',
      isStreaming: false,
      maxAttempts: 1,
      overallTimeoutMs: 10_000,
      streamMaxDurationMs: 600_000,
      trackedDb,
      now: beforeMidnight,
    });
    expect(handle.utcDate).toBe('2026-12-11');

    // Start new request on Dec 12 concurrently before Dec 11 request reconciles
    const dec12Handle = await services.writeBudget.beginGatewayReservation({
      requestId: 'req_dec12',
      isStreaming: false,
      maxAttempts: 1,
      overallTimeoutMs: 10_000,
      streamMaxDurationMs: 600_000,
      trackedDb,
      now: afterMidnight,
    });
    expect(dec12Handle.utcDate).toBe('2026-12-12');

    // Reconcile Dec 11 request AFTER midnight -> must update 2026-12-11 only!
    await services.writeBudget.reconcile(handle, trackedDb, { now: afterMidnight + 100 });
    await services.writeBudget.reconcile(dec12Handle, trackedDb, { now: afterMidnight + 200 });

    const dec11Row = await repos.writeBudget.getDailyStatus('2026-12-11');
    const dec12Row = await repos.writeBudget.getDailyStatus('2026-12-12');
    expect(dec11Row?.reserved_writes).toBe(0);
    expect(dec12Row?.reserved_writes).toBe(0);
    expect(dec11Row!.estimated_writes).toBeGreaterThan(0);
    expect(dec12Row!.estimated_writes).toBeGreaterThan(0);
  });

  it('H, I, J, K & L: enforces concurrent remaining budget, partial failure accounting, 75/85/95/98/99.5% thresholds, cron chunking, and fail-safe recovery after D1 error', async () => {
    // H: Remaining budget race protection under strict hardStopCap
    const { bundle, gwKey } = await seedGuardedGateway({ dailyLimit: 200, numProviders: 3, maxTotalAttempts: 1 });
    // Pre-seed 130 observed writes -> hardStopCap = floor(200 * 0.995) = 199, remaining = 69 -> fits ONLY 1 req reserving ~49!
    const today = utcDateString(Date.now());
    await bundle.db
      .prepare(
        `INSERT INTO d1_write_budget_daily (utc_date, reserved_writes, observed_writes, estimated_writes, highest_stage_alert, updated_at)
         VALUES (?, 0, 130, 130, 0, ?)`,
      )
      .bind(today, Date.now())
      .run();

    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    mockFetch.setDefault(() =>
      jsonResponse({
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }),
    );

    const raceResponses = await Promise.all(
      Array.from({ length: 5 }, (_v, idx) =>
        app.request(
          '/v1/chat/completions',
          {
            method: 'POST',
            headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: `h${idx}` }] }),
          },
          bundle.env,
          bundle.ctx,
        ),
      ),
    );
    const okCount = raceResponses.filter((r) => r.status === 200).length;
    const blockedCount = raceResponses.filter((r) => r.status === 503).length;
    expect(okCount).toBe(1);
    expect(blockedCount).toBe(4);

    // L: Fail-safe on temporary D1 budget store outage -> 503 BEFORE upstream fetch, then recovers when D1 returns!
    bundle.db.failOnPattern = /d1_write_budget_daily|d1_write_reservations/;
    mockFetch.reset();
    mockFetch.setDefault(() => {
      throw new Error('Upstream should NOT be called while D1 write guard fails closed');
    });
    const outRes = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'fail-safe' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(outRes.status).toBe(503);

    // Recover after temporary D1 failure -> requests succeed again!
    bundle.db.failOnPattern = null;
    await bundle.db
      .prepare('UPDATE d1_write_budget_daily SET observed_writes = 50, estimated_writes = 50 WHERE utc_date = ?')
      .bind(today)
      .run();
    mockFetch.setDefault(() =>
      jsonResponse({
        choices: [{ index: 0, message: { role: 'assistant', content: 'recovered' }, finish_reason: 'stop' }],
      }),
    );
    const recRes = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'ok-now' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(recRes.status).toBe(200);

    // I: Partial failure mid-request (rate limit writes succeed, usage_events INSERT throws) -> reconcile settles RL writes
    bundle.db.failOnPattern = /INSERT INTO usage_events/;
    const beforeFailRow = await bundle.db
      .prepare('SELECT estimated_writes FROM d1_write_budget_daily WHERE utc_date = ?')
      .bind(today)
      .first<{ estimated_writes: number }>();
    const partialRes = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'partial' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(partialRes.status).toBe(200); // Post-response usage failure still returns 200 to caller
    bundle.db.failOnPattern = null;
    const afterPartialRow = await bundle.db
      .prepare('SELECT reserved_writes, estimated_writes FROM d1_write_budget_daily WHERE utc_date = ?')
      .bind(today)
      .first<{ reserved_writes: number; estimated_writes: number }>();
    expect(afterPartialRow?.reserved_writes).toBe(0);
    expect(afterPartialRow!.estimated_writes).toBeGreaterThan(beforeFailRow!.estimated_writes);

    // J: Thresholds 75%, 85% (retry clamp <= 2), 95% (sheds usage_events while keeping usage_daily!) + single alert CAS
    await bundle.db.prepare('DELETE FROM alert_events').run();
    await bundle.db.prepare('DELETE FROM usage_events').run();
    await bundle.db.prepare('UPDATE routing_policies SET max_total_attempts = 5 WHERE is_active = 1').run();
    await bundle.db
      .prepare(`UPDATE settings SET value_json = '{"name":"Free","rows_written_per_day":10000,"verified":false}' WHERE key = 'plan.d1'`)
      .run();

    // 75% warning via concurrent bursts -> only 1 warning alert inserted!
    await bundle.db
      .prepare('UPDATE d1_write_budget_daily SET reserved_writes = 0, observed_writes = 7550, estimated_writes = 7550, highest_stage_alert = 0 WHERE utc_date = ?')
      .bind(today)
      .run();
    await Promise.all([
      app.request('/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'j75a' }] }),
      }, bundle.env, bundle.ctx),
      app.request('/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'j75b' }] }),
      }, bundle.env, bundle.ctx),
    ]);
    const alerts75 = await bundle.db
      .prepare("SELECT severity FROM alert_events WHERE type = 'hosting_threshold'")
      .all<{ severity: string }>();
    expect(alerts75.results.length).toBe(1);
    expect(alerts75.results[0]!.severity).toBe('warning');

    // 85% clamps max retries from 5 -> 2
    await bundle.db
      .prepare('UPDATE d1_write_budget_daily SET reserved_writes = 0, observed_writes = 8550, estimated_writes = 8550 WHERE utc_date = ?')
      .bind(today)
      .run();
    mockFetch.reset();
    mockFetch.enqueue(() => jsonResponse({ error: { message: 'e1' } }, 503));
    mockFetch.enqueue(() => jsonResponse({ error: { message: 'e2' } }, 503));
    mockFetch.enqueue(() => jsonResponse({ choices: [{ index: 0, message: { role: 'assistant', content: 'should not reach 3' }, finish_reason: 'stop' }] }));
    const res85 = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'j85' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(res85.status).toBe(502); // Upstream 503x2 mapped to 502; retry loop clamped strictly to 2 attempts instead of 3+!
    expect(mockFetch.calls.length).toBe(2); // Clamped strictly to 2 attempts instead of 3+!

    // 95% emergency sheds usage_events & preserves usage_daily!
    await bundle.db.prepare("UPDATE providers SET health_status = 'healthy', circuit_open_until = NULL, consecutive_failures = 0").run();
    await bundle.db.prepare("UPDATE credentials SET health_status = 'healthy', cooldown_until = NULL, consecutive_failures = 0").run();
    await bundle.db
      .prepare('UPDATE d1_write_budget_daily SET reserved_writes = 0, observed_writes = 9550, estimated_writes = 9550 WHERE utc_date = ?')
      .bind(today)
      .run();
    mockFetch.reset();
    mockFetch.setDefault(() =>
      jsonResponse({
        choices: [{ index: 0, message: { role: 'assistant', content: 'agg-only' }, finish_reason: 'stop' }],
      }),
    );
    const ueBefore95 = await bundle.db.prepare('SELECT COUNT(*) AS cnt FROM usage_events').first<{ cnt: number }>();
    const udBefore95 = await bundle.db.prepare('SELECT COALESCE(SUM(attempts_count), 0) AS cnt FROM usage_daily').first<{ cnt: number }>();
    const res95 = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'j95' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(res95.status).toBe(200);
    const ueAfter95 = await bundle.db.prepare('SELECT COUNT(*) AS cnt FROM usage_events').first<{ cnt: number }>();
    const udAfter95 = await bundle.db.prepare('SELECT COALESCE(SUM(attempts_count), 0) AS cnt FROM usage_daily').first<{ cnt: number }>();
    expect(ueAfter95!.cnt).toBe(ueBefore95!.cnt); // granular usage_events SHED!
    expect(udAfter95!.cnt).toBe(udBefore95!.cnt + 1); // daily aggregate PRESERVED!

    // K: >= 98% produces zero guard alert writes & cron retention skips; >= 99.5% fails closed with 0 D1 writes!
    const alertsCountBefore98 = await bundle.db.prepare('SELECT COUNT(*) AS cnt FROM alert_events').first<{ cnt: number }>();
    await bundle.db
      .prepare('UPDATE d1_write_budget_daily SET reserved_writes = 0, observed_writes = 9820, estimated_writes = 9820 WHERE utc_date = ?')
      .bind(today)
      .run();
    const res98 = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'k98' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(res98.status).toBe(200);
    const alertsCountAfter98 = await bundle.db.prepare('SELECT COUNT(*) AS cnt FROM alert_events').first<{ cnt: number }>();
    expect(alertsCountAfter98!.cnt).toBe(alertsCountBefore98!.cnt);

    // At 99.5%+ hard stop -> 0 RL / 0 upstream / 0 ledger mutations
    await bundle.db
      .prepare('UPDATE d1_write_budget_daily SET reserved_writes = 0, observed_writes = 9960, estimated_writes = 9960 WHERE utc_date = ?')
      .bind(today)
      .run();
    mockFetch.reset();
    bundle.db.resetStats();
    const res995 = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'k995' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(res995.status).toBe(503);
    expect(bundle.db.stats.totalChanges).toBe(0);
    expect(mockFetch.calls.length).toBe(0);
  });

  it('enforces 0004_d1_write_budget.sql CHECK constraints and CronService midnight retention skip (>=75%) & <=10% chunking + hourly recovery', async () => {
    const { bundle } = await seedGuardedGateway({ dailyLimit: 10_000, numProviders: 1, maxTotalAttempts: 1 });
    const trackedDb = new TrackedD1Database(bundle.db);
    const { repos, services } = createContainer({ ...bundle.env, DB: trackedDb });

    // Migration 0004 CHECK constraints reject invalid reservation states and negative reserved_writes
    await expect(
      bundle.db
        .prepare(
          `INSERT INTO d1_write_reservations
           (id, request_id, utc_date, reserved_writes, is_streaming, status, lease_ms, expires_at, created_at, updated_at)
           VALUES ('bad_status', 'req_bad', '2026-12-11', 10, 0, 'invalid_state', 30000, 9999999999999, 1000, 1000)`,
        )
        .run(),
    ).rejects.toThrow();

    await expect(
      bundle.db
        .prepare(
          `INSERT INTO d1_write_budget_daily (utc_date, reserved_writes, observed_writes, estimated_writes, highest_stage_alert, updated_at)
           VALUES ('2026-12-10', -5, 0, 0, 0, 1000)`,
        )
        .run(),
    ).rejects.toThrow();

    // Seed expired crashed reservation + active reservation, plus 200 expired usage_events (>10% batch cap = 1000 writes -> max 142 rows)
    const midnightNow = Date.parse('2026-12-11T00:15:00.000Z');
    const expiredTs = midnightNow - 120 * 86_400_000;
    const todayDate = utcDateString(midnightNow);

    const activeHandle = await services.writeBudget.beginGatewayReservation({
      requestId: 'req_cron_active',
      isStreaming: false,
      maxAttempts: 1,
      overallTimeoutMs: 60_000,
      streamMaxDurationMs: 600_000,
      trackedDb,
      now: midnightNow,
    });
    const crashedHandle = await services.writeBudget.beginGatewayReservation({
      requestId: 'req_cron_crashed',
      isStreaming: false,
      maxAttempts: 1,
      overallTimeoutMs: 5_000,
      streamMaxDurationMs: 600_000,
      trackedDb,
      now: midnightNow - 120_000,
    });
    expect(activeHandle.enabled).toBe(true);
    expect(crashedHandle.enabled).toBe(true);

    for (let i = 0; i < 200; i++) {
      await bundle.db
        .prepare(
          `INSERT INTO usage_events (id, request_id, attempt_no, client_id, provider_id, credential_id, status, token_source, created_at)
           VALUES (?, ?, 1, 'c_guard', 'p1', 'cred_1', 'success', 'unavailable', ?)`,
        )
        .bind(`usg_old_${i}`, `req_old_${i}`, expiredTs)
        .run();
    }

    // Case 1: Stage >= 75% -> midnight cron recovers crashed worker (leaving active intact) and SKIPS bulk retention
    await bundle.db
      .prepare('UPDATE d1_write_budget_daily SET observed_writes = 7600, estimated_writes = 7600 WHERE utc_date = ?')
      .bind(todayDate)
      .run();
    const skipRes = await services.cron.runHourly({ now: midnightNow });
    expect(skipRes.abandonedReservationsRecovered).toBe(1);
    expect(skipRes.retentionRan).toBe(false);
    const remainingOldAt75 = await bundle.db
      .prepare('SELECT COUNT(*) AS cnt FROM usage_events')
      .first<{ cnt: number }>();
    expect(remainingOldAt75?.cnt).toBe(200);

    const activeRowAfterHourly = await repos.writeBudget.getReservationById(activeHandle.reservationId);
    const crashedRowAfterHourly = await repos.writeBudget.getReservationById(crashedHandle.reservationId);
    expect(activeRowAfterHourly?.status).toBe('active');
    expect(crashedRowAfterHourly?.status).toBe('recovered');

    // Case 2: Stage < 75% -> midnight cron runs retention chunked strictly to <= 10% daily write cap (floor(1000 / 7) = 142 rows)
    await bundle.db
      .prepare('UPDATE d1_write_budget_daily SET observed_writes = 1000, estimated_writes = 1000 WHERE utc_date = ?')
      .bind(todayDate)
      .run();
    const chunkRes = await services.cron.runHourly({ now: midnightNow });
    expect(chunkRes.retentionRan).toBe(true);
    expect(chunkRes.deletedCounts.usage_events).toBe(142);
    const remainingOldAfterChunk = await bundle.db
      .prepare('SELECT COUNT(*) AS cnt FROM usage_events')
      .first<{ cnt: number }>();
    expect(remainingOldAfterChunk?.cnt).toBe(58);
  });

  it('aborts SSE startup cleanly with 503 on initial heartbeat failure or lost reservation without returning HTTP 200', async () => {
    const { bundle, gwKey } = await seedGuardedGateway({ dailyLimit: 50_000, numProviders: 1, maxTotalAttempts: 1 });
    await bundle.db.prepare("UPDATE settings SET value_json = '5000' WHERE key = 'gateway.stream_max_duration_ms'").run();
    await bundle.db.prepare('UPDATE routing_policies SET request_timeout_ms = 5000 WHERE is_active = 1').run();

    const app = createApp({
      preAuthLimiter: new InMemoryIpLimiter(500),
      gatewayOptions: {
        heartbeatIntervalMs: 30,
        leaseExtensionMs: 120,
        heartbeatTimeoutMs: 40,
      },
    });

    // Subcase A: Startup heartbeat DB failure (heartbeatReservation throws at start())
    let upstreamCancelledA = false;
    const enc = new TextEncoder();
    const sseBodyA = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode('data: {"id":"1","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n'));
      },
      cancel() {
        upstreamCancelledA = true;
      },
    });
    mockFetch.enqueue(() => new Response(sseBodyA, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    bundle.db.failOnPattern = /RETURNING heartbeats_writes/;

    const resA = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', stream: true, messages: [{ role: 'user', content: 'start-fail' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    bundle.db.failOnPattern = null;

    expect(resA.status).toBe(503);
    expect(upstreamCancelledA).toBe(true);
    const rsvA = await bundle.db
      .prepare('SELECT status FROM d1_write_reservations ORDER BY created_at DESC LIMIT 1')
      .first<{ status: string }>();
    expect(rsvA?.status).toBe('reconciled');
    const today = utcDateString(Date.now());
    const dailyA = await bundle.db
      .prepare('SELECT reserved_writes FROM d1_write_budget_daily WHERE utc_date = ?')
      .bind(today)
      .first<{ reserved_writes: number }>();
    expect(dailyA?.reserved_writes).toBe(0);

    // Subcase B: Startup heartbeat returns active=false (reservation closed externally before start)
    const { WriteBudgetRepository } = await import('../src/repositories/write-budget.repository');
    const hbSpy = vi
      .spyOn(WriteBudgetRepository.prototype, 'heartbeatReservation')
      .mockResolvedValueOnce({ active: false, heartbeatsWrites: 0 });

    let upstreamCancelledB = false;
    const sseBodyB = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode('data: {"id":"2","choices":[{"index":0,"delta":{"content":"hi2"}}]}\n\n'));
      },
      cancel() {
        upstreamCancelledB = true;
      },
    });
    mockFetch.enqueue(() => new Response(sseBodyB, { status: 200, headers: { 'content-type': 'text/event-stream' } }));

    const resB = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', stream: true, messages: [{ role: 'user', content: 'lost-start' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    hbSpy.mockRestore();

    expect(resB.status).toBe(503);
    expect(upstreamCancelledB).toBe(true);
    const dailyB = await bundle.db
      .prepare('SELECT reserved_writes FROM d1_write_budget_daily WHERE utc_date = ?')
      .bind(today)
      .first<{ reserved_writes: number }>();
    expect(dailyB?.reserved_writes).toBe(0);
  });

  it('survives temporary D1 outage mid-stream within lease margin and terminates cleanly on prolonged D1 outage or reservation loss', async () => {
    const { bundle, gwKey } = await seedGuardedGateway({ dailyLimit: 50_000, numProviders: 1, maxTotalAttempts: 1 });
    await bundle.db.prepare("UPDATE settings SET value_json = '5000' WHERE key = 'gateway.stream_max_duration_ms'").run();
    await bundle.db.prepare('UPDATE routing_policies SET request_timeout_ms = 5000 WHERE is_active = 1').run();
    const enc = new TextEncoder();
    const today = utcDateString(Date.now());

    // Case 1: Temporary D1 outage (1 failed active beat, then recovered before lease expiry) -> stream succeeds 200!
    const appTemp = createApp({
      preAuthLimiter: new InMemoryIpLimiter(500),
      gatewayOptions: {
        heartbeatIntervalMs: 30,
        leaseExtensionMs: 220,
        heartbeatTimeoutMs: 40,
        heartbeatMaxConsecutiveFailures: 3,
      },
    });
    let tempController!: ReadableStreamDefaultController<Uint8Array>;
    const tempBody = new ReadableStream<Uint8Array>({
      start(controller) {
        tempController = controller;
        controller.enqueue(enc.encode('data: {"id":"1","choices":[{"index":0,"delta":{"role":"assistant","content":"part1"}}]}\n\n'));
      },
    });
    mockFetch.enqueue(() => new Response(tempBody, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const waitTemp: Promise<unknown>[] = [];
    const ctxTemp = {
      waitUntil: (p: Promise<unknown>) => waitTemp.push(p),
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;

    const resTemp = await appTemp.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', stream: true, messages: [{ role: 'user', content: 'temp-outage' }] }),
      },
      bundle.env,
      ctxTemp,
    );
    expect(resTemp.status).toBe(200);
    // Inject temporary D1 failure AFTER startup succeeded, then recover before lease expires
    bundle.db.failOnPattern = /RETURNING heartbeats_writes/;
    await new Promise((r) => setTimeout(r, 45));
    bundle.db.failOnPattern = null;
    await new Promise((r) => setTimeout(r, 85));
    tempController.enqueue(enc.encode('data: {"id":"1","choices":[{"index":0,"delta":{"content":"part2"}}]}\n\n'));
    tempController.enqueue(enc.encode('data: [DONE]\n\n'));
    tempController.close();

    const textTemp = await resTemp.text();
    await Promise.all(waitTemp);
    expect(textTemp).toContain('part2');
    expect(textTemp).toContain('[DONE]');

    // Case 2: Prolonged D1 outage -> aborts stalled stream via onLostReservation instead of continuing unprotected
    const appProlonged = createApp({
      preAuthLimiter: new InMemoryIpLimiter(500),
      gatewayOptions: {
        heartbeatIntervalMs: 25,
        leaseExtensionMs: 140,
        heartbeatTimeoutMs: 30,
        heartbeatMaxConsecutiveFailures: 2,
      },
    });
    let prolongedCancelled = false;
    const stalledProlongedBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode('data: {"id":"p","choices":[{"index":0,"delta":{"content":"first"}}]}\n\n'));
      },
      cancel() {
        prolongedCancelled = true;
      },
    });
    mockFetch.enqueue(() => new Response(stalledProlongedBody, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const waitProlonged: Promise<unknown>[] = [];
    const ctxProlonged = {
      waitUntil: (p: Promise<unknown>) => waitProlonged.push(p),
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;

    const resProlonged = await appProlonged.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', stream: true, messages: [{ role: 'user', content: 'prolonged' }] }),
      },
      bundle.env,
      ctxProlonged,
    );
    expect(resProlonged.status).toBe(200);
    // Inject prolonged outage while active stream waits on next chunk
    bundle.db.failOnPattern = /RETURNING heartbeats_writes/;
    const outProlonged = await resProlonged.text();
    bundle.db.failOnPattern = null;
    await Promise.all(waitProlonged);

    expect(prolongedCancelled).toBe(true);
    expect(outProlonged).toContain('"error"');
    expect(outProlonged).toContain('write-budget lease lost');

    // Case 3: Stream cancellation after external reservation loss (active -> recovered) with no double-counting
    const appLoss = createApp({
      preAuthLimiter: new InMemoryIpLimiter(500),
      gatewayOptions: {
        heartbeatIntervalMs: 30,
        leaseExtensionMs: 150,
        heartbeatTimeoutMs: 40,
      },
    });
    let lossCancelled = false;
    const stalledLossBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode('data: {"id":"l","choices":[{"index":0,"delta":{"content":"hello"}}]}\n\n'));
      },
      cancel() {
        lossCancelled = true;
      },
    });
    mockFetch.enqueue(() => new Response(stalledLossBody, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const waitLoss: Promise<unknown>[] = [];
    const ctxLoss = {
      waitUntil: (p: Promise<unknown>) => waitLoss.push(p),
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;

    const resLoss = await appLoss.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', stream: true, messages: [{ role: 'user', content: 'external-loss' }] }),
      },
      bundle.env,
      ctxLoss,
    );
    expect(resLoss.status).toBe(200);

    // Simulate an external operator/recovery worker forcibly recovering the active lease mid-stream
    const { repos } = createContainer(bundle.env);
    const activeRsv = await bundle.db
      .prepare("SELECT id, utc_date, reserved_writes, expires_at FROM d1_write_reservations WHERE status = 'active' ORDER BY created_at DESC LIMIT 1")
      .first<{ id: string; utc_date: string; reserved_writes: number; expires_at: number }>();
    expect(activeRsv).not.toBeNull();
    const recOk = await repos.writeBudget.recoverSingleReservation({
      reservationId: activeRsv!.id,
      utcDate: activeRsv!.utc_date,
      reservedAmount: activeRsv!.reserved_writes,
      settledPhysicalWrites: 25,
      cutoffNow: activeRsv!.expires_at,
      now: Date.now(),
    });
    expect(recOk).toBe(true);
    const dailyRightAfterRecover = await repos.writeBudget.getDailyStatus(today);

    const outLoss = await resLoss.text();
    await Promise.all(waitLoss);

    expect(lossCancelled).toBe(true);
    expect(outLoss).toContain('"error"');
    expect(outLoss).toContain('write-budget lease lost');
    // Late pumpPromise reconcile must see status='recovered' and NOT double-subtract reserved_writes or double-count writes!
    const dailyAfterLateReconcile = await repos.writeBudget.getDailyStatus(today);
    expect(dailyAfterLateReconcile?.reserved_writes).toBe(0);
    expect(dailyAfterLateReconcile?.estimated_writes).toBe(dailyRightAfterRecover?.estimated_writes);
  });

  it('prevents overlapping heartbeats, handles heartbeat timeouts deterministically, and preserves active leases during concurrent recovery', async () => {
    const { bundle } = await seedGuardedGateway({ dailyLimit: 50_000, numProviders: 1, maxTotalAttempts: 1 });
    const trackedDb = new TrackedD1Database(bundle.db);
    const { repos, services } = createContainer({ ...bundle.env, DB: trackedDb });

    // Subtest 1: Slow heartbeat (> intervalMs, < timeoutMs) serializes strictly (maxInFlight === 1)
    const { WriteBudgetRepository } = await import('../src/repositories/write-budget.repository');
    let concurrentInFlight = 0;
    let maxObservedInFlight = 0;
    let callsSlow = 0;
    const slowSpy = vi
      .spyOn(WriteBudgetRepository.prototype, 'heartbeatReservation')
      .mockImplementation(async () => {
        concurrentInFlight += 1;
        maxObservedInFlight = Math.max(maxObservedInFlight, concurrentInFlight);
        callsSlow += 1;
        await new Promise((r) => setTimeout(r, 45)); // Longer than 20ms intervalMs
        concurrentInFlight -= 1;
        return { active: true, heartbeatsWrites: callsSlow * 2 };
      });

    const slowHandle = {
      enabled: true,
      reservationId: 'rsv_slow_serial',
      requestId: 'req_slow_serial',
      utcDate: '2026-12-11',
      reservedWrites: 40,
      dailyLimit: 50_000,
      stage: 0 as const,
      isStreaming: true,
      expiresAt: Date.now() + 200,
      baselineSnapshot: trackedDb.getSnapshot(),
      reserveReportedMetaWrites: 0,
      reserveEstimatedWrites: 0,
      reconciled: false,
      handedOffToStream: true,
      heartbeatIntervalMs: 20,
      leaseExtensionMs: 120,
    };
    const slowCtrl = services.writeBudget.createStreamHeartbeatController(slowHandle, {
      intervalMs: 20,
      leaseExtensionMs: 120,
      heartbeatTimeoutMs: 150,
    });
    await slowCtrl.start();
    await new Promise((r) => setTimeout(r, 110));
    await slowCtrl.stop();
    slowSpy.mockRestore();

    expect(callsSlow).toBeGreaterThanOrEqual(2);
    expect(maxObservedInFlight).toBe(1);

    // Subtest 2: Wedged hanging heartbeat times out without overlapping DB calls and triggers onLostReservation('heartbeat_timeout')
    let releaseWedged!: () => void;
    let wedgedCalls = 0;
    const wedgedReasons: string[] = [];
    const wedgedSpy = vi
      .spyOn(WriteBudgetRepository.prototype, 'heartbeatReservation')
      .mockImplementation(async () => {
        wedgedCalls += 1;
        if (wedgedCalls === 1) return { active: true, heartbeatsWrites: 2 };
        await new Promise<void>((resolve) => {
          releaseWedged = resolve;
        });
        return { active: true, heartbeatsWrites: 4 };
      });

    const wedgedHandle = { ...slowHandle, reservationId: 'rsv_wedged', expiresAt: Date.now() + 200 };
    const wedgedCtrl = services.writeBudget.createStreamHeartbeatController(wedgedHandle, {
      intervalMs: 20,
      leaseExtensionMs: 120,
      heartbeatTimeoutMs: 25,
      maxConsecutiveFailures: 2,
      onLostReservation: (reason) => wedgedReasons.push(reason),
    });
    await wedgedCtrl.start();
    await new Promise((r) => setTimeout(r, 150));
    await wedgedCtrl.stop();
    releaseWedged?.();
    wedgedSpy.mockRestore();

    expect(wedgedCalls).toBe(2); // Initial ok + 1 wedged call; retry never launches a 2nd overlapping DB call!
    expect(wedgedCtrl.isLost()).toBe(true);
    expect(wedgedCtrl.getLossReason()).toBe('heartbeat_timeout');
    expect(wedgedReasons).toEqual(['heartbeat_timeout']);

    // Subtest 3: Startup hanging heartbeat rejects start() immediately with heartbeat_timeout
    const startupHungReasons: string[] = [];
    const startupSpy = vi
      .spyOn(WriteBudgetRepository.prototype, 'heartbeatReservation')
      .mockImplementation(() => new Promise(() => {}));
    const startupCtrl = services.writeBudget.createStreamHeartbeatController(
      { ...slowHandle, reservationId: 'rsv_start_timeout', expiresAt: Date.now() + 200 },
      {
        intervalMs: 20,
        leaseExtensionMs: 120,
        heartbeatTimeoutMs: 25,
        onLostReservation: (reason) => startupHungReasons.push(reason),
      },
    );
    await expect(startupCtrl.start()).rejects.toThrow(/lease could not be confirmed/i);
    await startupCtrl.stop();
    startupSpy.mockRestore();
    expect(startupHungReasons).toEqual(['heartbeat_timeout']);

    // Subtest 4: Concurrent heartbeat vs recovery worker + concurrent dual recovery workers
    const tRace = 1_765_441_000_000;
    const raceDate = utcDateString(tRace);
    const raceHandle = await services.writeBudget.beginGatewayReservation({
      requestId: 'req_hb_vs_recov',
      isStreaming: true,
      maxAttempts: 1,
      overallTimeoutMs: 10_000,
      streamMaxDurationMs: 20_000,
      trackedDb,
      now: tRace,
    });
    const staleExpiry = raceHandle.expiresAt;

    // Heartbeat commits first, extending expires_at past staleExpiry -> stale recovery MUST return false!
    const hbWin = await repos.writeBudget.heartbeatReservation({
      reservationId: raceHandle.reservationId,
      nextExpiresAt: staleExpiry + 60_000,
      heartbeatPhysicalCost: 2,
      now: staleExpiry,
    });
    expect(hbWin.active).toBe(true);
    const staleRecovery = await repos.writeBudget.recoverSingleReservation({
      reservationId: raceHandle.reservationId,
      utcDate: raceDate,
      reservedAmount: raceHandle.reservedWrites,
      settledPhysicalWrites: 15,
      cutoffNow: staleExpiry,
      now: staleExpiry + 1,
    });
    expect(staleRecovery).toBe(false);
    expect((await repos.writeBudget.getReservationById(raceHandle.reservationId))?.status).toBe('active');

    // Now simulate actual worker crash after new expiry + two recovery Workers racing concurrently
    const afterExtendedExpiry = staleExpiry + 65_000;
    const [rWorker1, rWorker2] = await Promise.all([
      services.writeBudget.recoverExpiredReservations(afterExtendedExpiry, 10),
      services.writeBudget.recoverExpiredReservations(afterExtendedExpiry, 10),
    ]);
    expect(rWorker1.recoveredCount + rWorker2.recoveredCount).toBe(1);
    const finalRaceDaily = await repos.writeBudget.getDailyStatus(raceDate);
    expect(finalRaceDaily?.reserved_writes).toBe(0);
    // Heartbeat on already-recovered reservation reports active=false cleanly
    const lateHb = await repos.writeBudget.heartbeatReservation({
      reservationId: raceHandle.reservationId,
      nextExpiresAt: afterExtendedExpiry + 60_000,
      heartbeatPhysicalCost: 2,
      now: afterExtendedExpiry + 5,
    });
    expect(lateHb.active).toBe(false);
  });

  it('TrackedD1PreparedStatement.first() delegates read-only queries to inner.first() without calling inner.all() while preserving write accounting for RETURNING queries', async () => {
    expect(isReadOnlySql('SELECT id FROM providers LIMIT 1')).toBe(true);
    expect(isReadOnlySql('  -- leading note\n/* block */ SELECT 1')).toBe(true);
    expect(isReadOnlySql('WITH c AS (SELECT 1 AS n) SELECT n FROM c')).toBe(true);
    expect(isReadOnlySql('PRAGMA table_info(providers)')).toBe(true);
    expect(isReadOnlySql('UPDATE providers SET enabled = 0 RETURNING id')).toBe(false);
    expect(isReadOnlySql('WITH ins AS (INSERT INTO alerts(id) VALUES (1) RETURNING id) SELECT id FROM ins')).toBe(false);

    let innerFirstCalls = 0;
    let innerAllCalls = 0;
    const rowsByQuery: Record<string, unknown> = {
      'SELECT 0 AS val': { val: 0 },
      'SELECT "" AS val': { val: '' },
      'SELECT false AS val': { val: false },
      'SELECT null AS val': null,
    };

    const fakeStmt = (sql: string): D1PreparedStatement => {
      const stmt: D1PreparedStatement = {
        bind: () => fakeStmt(sql),
        first: (async <T = unknown>(colName?: string): Promise<T | null> => {
          innerFirstCalls += 1;
          if (sql.includes('UPDATE settings')) {
            throw new Error('inner.first() should not be used for mutating RETURNING query');
          }
          const row = rowsByQuery[sql] as Record<string, unknown> | null | undefined;
          if (row === null || row === undefined) return null;
          if (colName !== undefined) return ((row[colName] as T | undefined) ?? null) as T | null;
          return row as T;
        }) as D1PreparedStatement['first'],
        all: (async <T = Record<string, unknown>>() => {
          innerAllCalls += 1;
          if (sql.startsWith('SELECT')) {
            throw new Error('inner.all() must NOT be called for read-only first() queries');
          }
          return {
            success: true,
            results: [{ id: 'row_1' } as T],
            meta: {
              duration: 1,
              size_after: 0,
              rows_read: 1,
              rows_written: 1,
              last_row_id: 1,
              changed_db: true,
              changes: 1,
            },
          };
        }) as D1PreparedStatement['all'],
        run: async () => {
          throw new Error('unexpected run()');
        },
        raw: (async () => []) as unknown as D1PreparedStatement['raw'],
      };
      return stmt;
    };

    const mockInnerDb = {
      prepare: (sql: string) => fakeStmt(sql),
      dump: async () => new ArrayBuffer(0),
      batch: async () => [],
      exec: async () => ({ count: 0, duration: 0 }),
    } as unknown as D1Database;

    const tracked = new TrackedD1Database(mockInnerDb);
    const snap0 = tracked.getSnapshot();

    // Falsy values (0, '', false) and null must preserve exact semantics and NOT call inner.all()
    expect(await tracked.prepare('SELECT 0 AS val').first<number>('val')).toBe(0);
    expect(await tracked.prepare('SELECT "" AS val').first<string>('val')).toBe('');
    expect(await tracked.prepare('SELECT false AS val').first<boolean>('val')).toBe(false);
    expect(await tracked.prepare('SELECT null AS val').first()).toBeNull();
    expect(await tracked.prepare('-- read comment\n/* block */ SELECT 0 AS val').first()).toBeNull();

    expect(innerFirstCalls).toBe(5);
    expect(innerAllCalls).toBe(0);

    const snapAfterReads = tracked.getSnapshot();
    expect(snapAfterReads.sqlStatements - snap0.sqlStatements).toBe(5);
    expect(snapAfterReads.d1ApiCalls - snap0.d1ApiCalls).toBe(5);
    expect(snapAfterReads.estimatedPhysicalWrites - snap0.estimatedPhysicalWrites).toBe(0);
    expect(snapAfterReads.reportedMetaRowsWritten - snap0.reportedMetaRowsWritten).toBe(0);

    // Mutating RETURNING statement preserves meta accounting via inner.all()
    const mutatingRow = await tracked
      .prepare("UPDATE d1_write_budget_daily SET reserved_writes = 1, updated_at = 1 WHERE utc_date = '2026-12-11' RETURNING id")
      .first<{ id: string }>();
    expect(mutatingRow).toEqual({ id: 'row_1' });
    expect(innerAllCalls).toBe(1);
    expect(innerFirstCalls).toBe(5);

    const snapAfterWrite = tracked.getSnapshot();
    expect(snapAfterWrite.reportedMetaRowsWritten - snapAfterReads.reportedMetaRowsWritten).toBe(1);
    expect(snapAfterWrite.estimatedPhysicalWrites - snapAfterReads.estimatedPhysicalWrites).toBe(1);

    // Also verify against real SqliteD1Database test helper
    const bundle = await createTestEnv();
    const realTracked = new TrackedD1Database(bundle.db);
    const colVal = await realTracked
      .prepare("SELECT value_json FROM settings WHERE key = 'security.d1_write_guard_enabled'")
      .first<string>('value_json');
    expect(colVal).toBe('false');
    expect(await realTracked.prepare("SELECT value_json FROM settings WHERE key = 'missing_key'").first()).toBeNull();
  });

  it('TrackedD1Database.batch() attributes conservative writes on ambiguous failures without counting confirmed rolled-back failures', async () => {
    // 1. Ambiguous failures (network drop, timeout, fetch TypeError) invoke recordUncertainFailure(sqls)
    // and skip read-only SELECT statements inside the batch.
    const makeMockDb = (batchErr: unknown) => {
      const dummyStmt = (): D1PreparedStatement =>
        ({
          bind: () => dummyStmt(),
          first: async () => null,
          all: async () => ({ success: true, results: [], meta: {} }),
          run: async () => ({ success: true, results: [], meta: {} }),
          raw: async () => [],
        }) as unknown as D1PreparedStatement;
      return {
        prepare: () => dummyStmt(),
        dump: async () => new ArrayBuffer(0),
        exec: async () => ({ count: 0, duration: 0 }),
        batch: async () => {
          throw batchErr;
        },
      } as unknown as D1Database;
    };

    const ambiguousErrors: unknown[] = [
      new Error('D1_ERROR: Network connection lost'),
      new Error('Request timed out while waiting for D1'),
      new TypeError('fetch failed'),
    ];

    for (const err of ambiguousErrors) {
      const tracked = new TrackedD1Database(makeMockDb(err));
      const before = tracked.getSnapshot();
      await expect(
        tracked.batch([
          tracked.prepare('SELECT id FROM providers LIMIT 1'),
          tracked.prepare("INSERT INTO usage_events (id) VALUES ('u1')"),
          tracked.prepare("INSERT INTO usage_daily (date, provider_id, credential_id, updated_at) VALUES ('2026-12-11', 'p1', 'c1', 1)"),
        ]),
      ).rejects.toThrow();
      const after = tracked.diffSince(before);
      expect(after.d1ApiCalls).toBe(1);
      expect(after.sqlStatements).toBe(0);
      expect(after.reportedMetaRowsWritten).toBe(0);
      expect(after.sqliteChanges).toBe(0);
      // SELECT adds 0; usage_events(8) + usage_daily(5) = 13 physical writes under 0005 schema
      expect(after.estimatedPhysicalWrites).toBe(13);
      expect(after.effectivePhysicalWrites).toBe(13);
    }

    // 2. Confirmed rolled-back / pre-execution errors (constraints, SQLite errors, D1_TYPE_ERROR, cause chain) add 0 writes
    const confirmedRollbackErrors: unknown[] = [
      new Error('D1_ERROR: UNIQUE constraint failed: providers.name'),
      Object.assign(new Error('D1_ERROR'), { cause: new Error('SQLITE_CONSTRAINT_CHECK: CHECK constraint failed') }),
      new Error("D1_TYPE_ERROR: Type 'undefined' not supported for value 'undefined'"),
      new Error('SQLITE_ERROR: no such table: non_existent_table'),
    ];

    for (const err of confirmedRollbackErrors) {
      const tracked = new TrackedD1Database(makeMockDb(err));
      const before = tracked.getSnapshot();
      await expect(
        tracked.batch([
          tracked.prepare("INSERT INTO usage_events (id) VALUES ('u1')"),
          tracked.prepare("INSERT INTO usage_daily (date, provider_id, credential_id, updated_at) VALUES ('2026-12-11', 'p1', 'c1', 1)"),
        ]),
      ).rejects.toThrow();
      const after = tracked.diffSince(before);
      expect(after.d1ApiCalls).toBe(1);
      expect(after.estimatedPhysicalWrites).toBe(0);
      expect(after.reportedMetaRowsWritten).toBe(0);
      expect(after.effectivePhysicalWrites).toBe(0);
    }

    // 3. Real transactional SQLite rollback leaves 0 writes attributed in TrackedD1Database AND 0 rows persisted,
    // and valid retry does NOT double-count the rolled-back attempt.
    const { bundle } = await seedGuardedGateway({ dailyLimit: 50_000, numProviders: 1, maxTotalAttempts: 1 });
    const realTracked = new TrackedD1Database(bundle.db);
    const snapPreRollback = realTracked.getSnapshot();

    await expect(
      realTracked.batch([
        realTracked.prepare(
          "INSERT INTO alert_events (id, type, severity, title, detail, dedupe_key, created_at) VALUES ('alt_rb', 'provider_outage', 'warning', 't', 'd', 'k_rb', 1)",
        ),
        realTracked.prepare(
          "INSERT INTO d1_write_budget_daily (utc_date, reserved_writes, observed_writes, estimated_writes, highest_stage_alert, updated_at) VALUES ('2026-12-10', -1, 0, 0, 0, 1)",
        ),
      ]),
    ).rejects.toThrow();

    const snapAfterRollback = realTracked.diffSince(snapPreRollback);
    expect(snapAfterRollback.d1ApiCalls).toBe(1);
    expect(snapAfterRollback.estimatedPhysicalWrites).toBe(0);
    expect(snapAfterRollback.reportedMetaRowsWritten).toBe(0);
    const alertAfterRollback = await bundle.db
      .prepare("SELECT id FROM alert_events WHERE id = 'alt_rb'")
      .first<{ id: string }>();
    expect(alertAfterRollback).toBeNull();

    // 4. Reconcile integration: ambiguous batch failure (+10) does NOT double-count failureSafetyMargin (+6)
    const { services, repos } = createContainer({ ...bundle.env, DB: realTracked });
    const today = '2099-12-13';
    const rsvHandle = await services.writeBudget.beginGatewayReservation({
      requestId: 'req_ambig_batch',
      isStreaming: false,
      maxAttempts: 1,
      overallTimeoutMs: 5_000,
      streamMaxDurationMs: 10_000,
      trackedDb: realTracked,
      now: Date.parse('2099-12-13T12:00:00.000Z'),
    });
    expect(rsvHandle.enabled).toBe(true);

    // Simulate ambiguous batch failure between baselineSnapshot and reconcile()
    realTracked.recordUncertainFailure([
      'SELECT 1',
      "INSERT INTO usage_events (id) VALUES ('u_ambig')",
      "INSERT INTO usage_daily (date, provider_id, credential_id, updated_at) VALUES ('2099-12-13', 'p1', 'c1', 1)",
    ]);
    await services.writeBudget.reconcile(rsvHandle, realTracked, {
      hadUncertainFailure: true,
      now: Date.parse('2099-12-13T12:00:01.000Z'),
    });
    const dailyAmbig = await repos.writeBudget.getDailyStatus(today);
    // Reserve(6) + batch uncertain(usage_events=8 + usage_daily=5 -> 13) + reconcile(3) = 22;
    // MUST NOT double-count extra failureSafetyMargin(6) -> 28
    expect(dailyAmbig?.reserved_writes).toBe(0);
    expect(dailyAmbig?.estimated_writes).toBe(rsvHandle.reserveEstimatedWrites + 13 + 3);
  });
});
