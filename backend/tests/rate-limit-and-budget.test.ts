import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { createContainer } from '../src/container';
import { EncryptionService } from '../src/services/encryption.service';
import { InMemoryIpLimiter } from '../src/services/rate-limit.service';
import { generatePrefixedKey, sha256Hex } from '../src/utils/crypto';
import { MockFetchController, jsonResponse } from './helpers/mock-fetch';
import { createTestEnv, TEST_ADMIN_TOKEN } from './helpers/test-env';

describe('Rate Limiting, KV Cache, D1 Write Budget, Hosting Truth & Cron Retention', () => {
  const mockFetch = new MockFetchController();

  beforeEach(() => {
    mockFetch.install();
    mockFetch.reset();
  });

  afterEach(() => {
    mockFetch.restore();
  });

  async function seedForGateway(numProviders = 3) {
    const bundle = await createTestEnv();
    const enc = new EncryptionService(bundle.env);
    const now = Date.now();

    const gwKey = generatePrefixedKey('rn_');
    await bundle.db
      .prepare(
        `INSERT INTO gateway_clients (id, label, key_hash, key_prefix, key_last4, enabled, rate_limit_per_min, created_at)
         VALUES ('c_load', 'load', ?, ?, ?, 1, 60, ?)`,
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

  it('enforces 60/min gateway rate limit across 100 concurrent requests & consumes 1 slot regardless of 3 fallback attempts', async () => {
    const { bundle, gwKey } = await seedForGateway(3);
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });

    // First verify: 1 request with 3 fallback attempts consumes 1 slot, writes 1 gateway_requests row & 3 usage_events
    mockFetch.enqueue(() => jsonResponse({ error: { message: 'e1' } }, 503));
    mockFetch.enqueue(() => jsonResponse({ error: { message: 'e2' } }, 503));
    mockFetch.enqueue(() =>
      jsonResponse({
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok3' }, finish_reason: 'stop' }],
      }),
    );

    const fbRes = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'fb' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(fbRes.status).toBe(200);

    const slotAfterOne = await bundle.db
      .prepare("SELECT count FROM rate_limit_windows WHERE scope = 'gw:c_load'")
      .first<{ count: number }>();
    expect(slotAfterOne?.count).toBe(1);

    const gwRowsAfterOne = await bundle.db
      .prepare('SELECT COUNT(*) AS cnt FROM gateway_requests')
      .first<{ cnt: number }>();
    expect(gwRowsAfterOne?.cnt).toBe(1);

    const usageRowsAfterOne = await bundle.db
      .prepare('SELECT COUNT(*) AS cnt FROM usage_events')
      .first<{ cnt: number }>();
    expect(usageRowsAfterOne?.cnt).toBe(3);

    // Clear rate_limit_windows & provider cooldowns and fire 100 concurrent requests against limit = 60
    await bundle.db.prepare('DELETE FROM rate_limit_windows').run();
    await bundle.db.prepare('DELETE FROM gateway_requests').run();
    await bundle.db.prepare('UPDATE providers SET health_status = \'healthy\', circuit_open_until = NULL, consecutive_failures = 0').run();
    mockFetch.setDefault(() =>
      jsonResponse({
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }),
    );

    const responses = await Promise.all(
      Array.from({ length: 100 }, (_v, idx) =>
        app.request(
          '/v1/chat/completions',
          {
            method: 'POST',
            headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: `r${idx}` }] }),
          },
          bundle.env,
          bundle.ctx,
        ),
      ),
    );

    const accepted = responses.filter((r) => r.status === 200);
    const rejected = responses.filter((r) => r.status === 429);
    expect(accepted.length).toBe(60);
    expect(rejected.length).toBe(40);
    expect(rejected[0]?.headers.get('retry-after')).toBeTruthy();

    // 401 and 429 do NOT create gateway_requests rows
    const gwCount = await bundle.db
      .prepare('SELECT COUNT(*) AS cnt FROM gateway_requests')
      .first<{ cnt: number }>();
    expect(gwCount?.cnt).toBe(60);
  });

  it('fails closed (503) when D1 rate limiter fails, returns 200 if D1 fails AFTER upstream response, and survives KV failure', async () => {
    const { bundle, gwKey } = await seedForGateway(1);
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });

    // D1 rate limit store fails -> 503 service_unavailable
    bundle.db.failOnPattern = /rate_limit_windows/;
    const rlFail = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'hi' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(rlFail.status).toBe(503);
    bundle.db.failOnPattern = null;

    // D1 fails ONLY on usage_events / gateway_requests writes AFTER provider response -> client still gets 200!
    mockFetch.enqueue(() =>
      jsonResponse({
        choices: [{ index: 0, message: { role: 'assistant', content: 'D1 survived' }, finish_reason: 'stop' }],
      }),
    );
    bundle.db.failOnPattern = /(INSERT INTO usage_events|INSERT INTO gateway_requests|INSERT INTO usage_daily)/;
    const postRespRes = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'hi' }] }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(postRespRes.status).toBe(200);
    bundle.db.failOnPattern = null;

    // KV warm cache hit performs 0 D1 queries & KV outage falls back to D1 cleanly
    const coldModels = await app.request(
      '/v1/models',
      { headers: { authorization: `Bearer ${gwKey}` } },
      bundle.env,
      bundle.ctx,
    );
    expect(coldModels.status).toBe(200);

    bundle.db.resetStats();
    const warmModels = await app.request(
      '/v1/models',
      { headers: { authorization: `Bearer ${gwKey}` } },
      bundle.env,
      bundle.ctx,
    );
    expect(warmModels.status).toBe(200);
    // Warm KV hit runs only the 1 SELECT for gateway_clients auth, 0 model/group D1 queries & 0 D1 writes!
    expect(bundle.db.stats.totalChanges).toBe(0);
    expect(bundle.db.stats.byOperation.select).toBe(1);

    bundle.kv.unavailable = true;
    const kvDownModels = await app.request(
      '/v1/models',
      { headers: { authorization: `Bearer ${gwKey}` } },
      bundle.env,
      bundle.ctx,
    );
    expect(kvDownModels.status).toBe(200);
  });

  it('keeps pre-auth admin rate limiting strictly zero D1 writes, bounds LRU memory, and fails closed on post-auth admin global limit', async () => {
    const bundle = await createTestEnv({ ENVIRONMENT: 'production' });
    const smallLimiter = new InMemoryIpLimiter(5);
    const app = createApp({ preAuthLimiter: smallLimiter });

    bundle.db.resetStats();
    // Missing CF-Connecting-IP in production throttles conservatively at 30/min with ZERO D1 queries/writes
    for (let i = 0; i < 31; i++) {
      const res = await app.request(
        '/admin/v1/session',
        { headers: { authorization: 'Bearer rna_wrong_token_000000000000' } },
        bundle.env,
        bundle.ctx,
      );
      if (i < 30) {
        expect(res.status).toBe(401);
      } else {
        expect(res.status).toBe(429);
      }
    }
    expect(bundle.db.stats.statementsExecuted).toBe(0);

    // LRU cap bounded to maxEntries=5
    for (let ip = 1; ip <= 12; ip++) {
      smallLimiter.checkAndIncrement(`admin_ip:198.51.100.${ip}`, 300);
    }
    expect(smallLimiter.getDiagnostics().trackedKeys).toBeLessThanOrEqual(5);

    // Post-auth admin global D1 failure fails closed 503
    smallLimiter.reset();
    bundle.db.failOnPattern = /rate_limit_windows/;
    const adminFail = await app.request(
      '/admin/v1/session',
      {
        headers: {
          authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
          'cf-connecting-ip': '203.0.113.10',
        },
      },
      bundle.env,
      bundle.ctx,
    );
    expect(adminFail.status).toBe(503);
  });

  it('tracks D1 WriteStats within docs/02-database.md budgets for N=0,1,2,3,5 attempts and runs cron retention safely', async () => {
    const { bundle, gwKey } = await seedForGateway(5);
    await bundle.db.prepare('UPDATE routing_policies SET max_total_attempts = 5').run();
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });

    // Pre-seed one clean request outside backoff to avoid cred_1 last_used_at noise across N measurements:
    for (const targetFailures of [0, 1, 2, 3, 4]) {
      await bundle.db.prepare('DELETE FROM rate_limit_windows').run();
      await bundle.db
        .prepare("UPDATE credentials SET health_status = 'healthy', cooldown_until = NULL, consecutive_failures = 0, last_used_at = ?")
        .bind(Date.now())
        .run();
      await bundle.db
        .prepare("UPDATE providers SET health_status = 'healthy', circuit_open_until = NULL, consecutive_failures = 0")
        .run();
      mockFetch.reset();

      for (let f = 0; f < targetFailures; f++) {
        mockFetch.enqueue(() => jsonResponse({ error: { message: 'fail' } }, 503));
      }
      if (targetFailures === 0) {
        mockFetch.enqueue(() =>
          jsonResponse({ error: { message: 'bad param' } }, 400), // N=0? Actually N=1 failure below; N=0 is client_error!
        );
      } else {
        mockFetch.enqueue(() =>
          jsonResponse({
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          }),
        );
      }

      if (targetFailures === 0) {
        // Pre-attempt client validation failure (after rate limit): 1 rl + 1 gw_req = 2 writes!
        mockFetch.reset();
        bundle.db.resetStats();
        const cErr = await app.request(
          '/v1/chat/completions',
          {
            method: 'POST',
            headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'unknown-group', messages: [{ role: 'user', content: 'hi' }] }),
          },
          bundle.env,
          bundle.ctx,
        );
        expect(cErr.status).toBe(404);
        expect(bundle.db.stats.totalChanges).toBeLessThanOrEqual(4);
      } else {
        const attemptsCount = targetFailures + 1; // 2, 3, 4, 5 attempts
        bundle.db.resetStats();
        const okRes = await app.request(
          '/v1/chat/completions',
          {
            method: 'POST',
            headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'fast-free', messages: [{ role: 'user', content: 'budget' }] }),
          },
          bundle.env,
          bundle.ctx,
        );
        expect(okRes.status).toBe(200);
        // Metric A (D1 API calls) <= 25 (<50 Free limit) and Metric B (totalChanges) bounded
        expect(bundle.db.stats.apiCalls).toBeLessThanOrEqual(25);
        expect(bundle.db.stats.totalChanges).toBeLessThanOrEqual(2 + attemptsCount * 5 + 4);
      }
    }

    // Hosting truth labels: unconfigured CF analytics reports 'unavailable', never '0'
    const { services } = createContainer(bundle.env);
    const hostingBefore = await services.hosting.getHostingReport();
    expect((hostingBefore.worker_requests as { value: unknown; status: string })).toMatchObject({
      value: null,
      status: 'unavailable',
    });

    // Insert 2 hosting_metrics snapshots older than 30 days + test retention preserves latest snapshot & gw_daily window
    const now = Date.now();
    const oldTs = now - 40 * 86_400_000;
    await bundle.db.batch([
      bundle.db
        .prepare(
          `INSERT INTO hosting_metrics (id, metric_name, metric_value, unit, status, source, coverage, observed_at)
           VALUES ('hm_old_1', 'worker_requests_daily', 100, 'requests', 'cloudflare_reported', 'cloudflare_api', 'account_wide', ?)`,
        )
        .bind(oldTs - 1000),
      bundle.db
        .prepare(
          `INSERT INTO hosting_metrics (id, metric_name, metric_value, unit, status, source, coverage, observed_at)
           VALUES ('hm_old_latest', 'worker_requests_daily', 250, 'requests', 'cloudflare_reported', 'cloudflare_api', 'account_wide', ?)`,
        )
        .bind(oldTs),
      // Expired per-minute window + active daily window whose expires_at is future
      bundle.db
        .prepare(
          `INSERT INTO rate_limit_windows (scope, window_start, count, updated_at, expires_at)
           VALUES ('gw:c_load', 1000, 5, 1000, ?)`,
        )
        .bind(now - 1000),
      bundle.db
        .prepare(
          `INSERT INTO rate_limit_windows (scope, window_start, count, updated_at, expires_at)
           VALUES ('gw_daily:c_load', 1000, 5, 1000, ?)`,
        )
        .bind(now + 3600_000),
    ]);

    const cronRes = await services.cron.runHourly({ forceDailyRetention: true, now });
    expect(cronRes.retentionRan).toBe(true);
    expect(cronRes.expiredRateLimitDeleted).toBeGreaterThanOrEqual(1);

    // Daily rate limit window survived hourly cleanup!
    const dailyStillThere = await bundle.db
      .prepare("SELECT * FROM rate_limit_windows WHERE scope = 'gw_daily:c_load'")
      .first();
    expect(dailyStillThere).not.toBeNull();

    // Latest hosting snapshot preserved even though older than 30 days, and labeled 'stale'
    const hmCount = await bundle.db
      .prepare('SELECT COUNT(*) AS cnt FROM hosting_metrics')
      .first<{ cnt: number }>();
    expect(hmCount?.cnt).toBe(1);
    const hostingStale = await services.hosting.getHostingReport();
    expect((hostingStale.worker_requests as { value: number; status: string })).toMatchObject({
      value: 250,
      status: 'stale',
    });
  });

  it('wires d1_write_guard_enabled shedding, threshold alerts, metrics.refresh_interval_seconds cooldown, and scheduled() handler', async () => {
    const bundle = await createTestEnv({
      CF_ANALYTICS_TOKEN: 'cf_test_token',
      CF_ACCOUNT_ID: 'cf_acc_123',
    });
    const { services } = createContainer(bundle.env);

    // 1. Threshold alerts via QuotaService.saveSnapshots (95% used -> emergency alert)
    await bundle.db
      .prepare(
        `INSERT INTO providers (id, name, base_url, adapter_type, auth_type, created_at, updated_at)
         VALUES ('p_q', 'Groq', 'https://api.groq.com/openai/v1', 'openai_compatible', 'bearer', 1, 1)`,
      )
      .run();
    await services.quotas.saveSnapshots('p_q', 'cred_q', [
      { metric: 'requests', period: 'day', limitValue: 100, remainingValue: 5, resetAt: null, source: 'provider_header' },
    ]);
    const quotaAlert = await bundle.db
      .prepare("SELECT type, severity FROM alert_events WHERE resource_id = 'cred_q'")
      .first<{ type: string; severity: string }>();
    expect(quotaAlert).toMatchObject({ type: 'usage_threshold', severity: 'emergency' });

    // 2. security.d1_write_guard_enabled sheds non-critical quota_snapshots when >= 90% of plan.d1 limit
    await bundle.db.prepare("UPDATE settings SET value_json = 'true' WHERE key = 'security.d1_write_guard_enabled'").run();
    await bundle.db
      .prepare(`UPDATE settings SET value_json = '{"name":"Free","rows_written_per_day":10,"verified":false}' WHERE key = 'plan.d1'`)
      .run();
    await bundle.db
      .prepare(
        `INSERT INTO gateway_requests (id, client_id, status, attempts, created_at)
         VALUES ('gwr_1', 'c1', 'success', 1, ?), ('gwr_2', 'c1', 'success', 1, ?),
                ('gwr_3', 'c1', 'success', 1, ?), ('gwr_4', 'c1', 'success', 1, ?),
                ('gwr_5', 'c1', 'success', 1, ?)`,
      )
      .bind(Date.now(), Date.now(), Date.now(), Date.now(), Date.now())
      .run();

    await services.quotas.saveSnapshots('p_q', 'cred_shed', [
      { metric: 'requests', period: 'day', limitValue: 100, remainingValue: 50, resetAt: null, source: 'provider_header' },
    ]);
    const shedSnap = await bundle.db
      .prepare("SELECT * FROM quota_snapshots WHERE credential_id = 'cred_shed'")
      .first();
    expect(shedSnap).toBeNull();

    // 3. HostingMetricsService GraphQL refresh + refresh_interval_seconds cooldown + Cron threshold alert
    mockFetch.enqueue(() =>
      jsonResponse({
        data: {
          viewer: {
            accounts: [
              {
                workersInvocationsAdaptive: [
                  { sum: { requests: 85_000, errors: 10, subrequests: 1000 }, quantiles: { cpuTimeP50: 1200 } },
                ],
              },
            ],
          },
        },
      }),
    );

    const worker = (await import('../src/index')).default;
    const waitPromises: Promise<unknown>[] = [];
    const customCtx = {
      waitUntil(p: Promise<unknown>) {
        waitPromises.push(p);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;
    worker.scheduled({ scheduledTime: Date.now(), cron: '0 * * * *', noRetry() {} } as ScheduledEvent, bundle.env, customCtx);
    await Promise.all(waitPromises);

    const workerAlert = await bundle.db
      .prepare("SELECT type, severity FROM alert_events WHERE resource_id = 'cloudflare_workers'")
      .first<{ type: string; severity: string }>();
    expect(workerAlert).toMatchObject({ type: 'hosting_threshold', severity: 'warning' });

    // Immediate second refresh skipped due to metrics.refresh_interval_seconds cooldown (60s)
    const secondRefresh = await services.hosting.refreshFromCloudflareAnalytics();
    expect(secondRefresh.updated).toBe(false);
    expect(secondRefresh.reason).toContain('refresh_interval_seconds');
  });
});
