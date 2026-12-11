import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { CredentialsRepository } from '../src/repositories/credentials.repository';
import { ProvidersRepository } from '../src/repositories/providers.repository';
import { InMemoryIpLimiter } from '../src/services/rate-limit.service';
import { MockFetchController, jsonResponse } from './helpers/mock-fetch';
import { createTestEnv, TEST_ADMIN_TOKEN } from './helpers/test-env';

describe('Phase 1B — Targeted Backend Correctness & Additive Admin Readiness', () => {
  const mockFetch = new MockFetchController();

  beforeEach(() => {
    mockFetch.install();
    mockFetch.reset();
  });

  afterEach(() => {
    mockFetch.restore();
  });

  async function adminRequest(
    app: ReturnType<typeof createApp>,
    bundle: Awaited<ReturnType<typeof createTestEnv>>,
    method: string,
    path: string,
    body?: unknown,
  ) {
    const res = await app.request(
      path,
      {
        method,
        headers: {
          authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      bundle.env,
      bundle.ctx,
    );
    const json = (await res.json()) as Record<string, unknown>;
    return { status: res.status, headers: res.headers, json };
  }

  it('Task 1: applies ?since= filter accurately across group_by=day, provider, credential, and model', async () => {
    const bundle = await createTestEnv();
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });

    const day1Ms = Date.UTC(2026, 11, 1, 10, 0, 0);
    const day2Ms = Date.UTC(2026, 11, 8, 12, 0, 0);
    const day3Ms = Date.UTC(2026, 11, 10, 15, 0, 0);
    const sinceMs = Date.UTC(2026, 11, 8, 0, 0, 0);

    // Seed usage_daily across 3 UTC days and 2 providers/credentials (p2/c2 only on day1)
    const dailyRows = [
      ['2026-12-01', 'prov_1', 'cred_1', 4, 3, 1, 1, 100, day1Ms],
      ['2026-12-01', 'prov_2', 'cred_2', 5, 5, 0, 0, 200, day1Ms],
      ['2026-12-08', 'prov_1', 'cred_1', 2, 2, 0, 0, 50, day2Ms],
      ['2026-12-10', 'prov_1', 'cred_1', 3, 2, 1, 0, 75, day3Ms],
    ] as const;

    for (const [date, provId, credId, att, ok, fail, rl, tok, upd] of dailyRows) {
      await bundle.db
        .prepare(
          `INSERT INTO usage_daily (
            date, provider_id, credential_id, attempts_count, success_count, failure_count,
            provider_rate_limit_count, provider_input_tokens, provider_output_tokens,
            provider_total_tokens, estimated_input_tokens, estimated_output_tokens,
            estimated_total_tokens, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, 0, 0, ?)`,
        )
        .bind(date, provId, credId, att, ok, fail, rl, tok, tok, upd)
        .run();
    }

    // Seed matching usage_events for group_by=model
    const eventRows = [
      ['ue_old', 'req_1', 1, 'prov_1', 'cred_1', 'fast-old', 'success', 100, 'provider_reported', day1Ms],
      ['ue_new_1', 'req_2', 1, 'prov_1', 'cred_1', 'fast-new', 'success', 50, 'provider_reported', day2Ms],
      ['ue_new_2', 'req_3', 1, 'prov_1', 'cred_1', 'fast-new', 'error', 0, 'unavailable', day3Ms],
    ] as const;

    for (const [id, reqId, attNo, provId, credId, modelId, status, tot, tokSrc, createdAt] of eventRows) {
      await bundle.db
        .prepare(
          `INSERT INTO usage_events (
            id, request_id, attempt_no, client_id, provider_id, credential_id,
            model_group_public_id, model_upstream_id, status, http_status, error_code,
            retryable, input_tokens, output_tokens, total_tokens, token_source,
            duration_ms, created_at
          ) VALUES (?, ?, ?, 'cli_1', ?, ?, ?, 'up-1', ?, 200, NULL, 0, ?, 0, ?, ?, 10, ?)`,
        )
        .bind(id, reqId, attNo, provId, credId, modelId, status, tot, tot, tokSrc, createdAt)
        .run();
    }

    // 1. group_by=day with ?since= excludes 2026-12-01
    const byDay = await adminRequest(
      app,
      bundle,
      'GET',
      `/admin/v1/usage/summary?group_by=day&since=${sinceMs}`,
    );
    expect(byDay.status).toBe(200);
    const dayData = byDay.json.data as {
      group_by: string;
      source: string;
      coverage: string;
      items: Array<Record<string, unknown>>;
    };
    expect(dayData.group_by).toBe('day');
    expect(dayData.source).toBe('local_d1_observed');
    expect(dayData.items.map((r) => r.date)).toEqual(['2026-12-10', '2026-12-08']);

    // 2. group_by=provider with ?since= excludes day1 (prov_2 disappears, prov_1 sums only 2 + 3 = 5)
    const byProvider = await adminRequest(
      app,
      bundle,
      'GET',
      `/admin/v1/usage/summary?group_by=provider&since=${sinceMs}`,
    );
    expect(byProvider.status).toBe(200);
    const provItems = (byProvider.json.data as { items: Array<Record<string, unknown>> }).items;
    expect(provItems).toHaveLength(1);
    expect(provItems[0]!.provider_id).toBe('prov_1');
    expect(provItems[0]!.attempts_count).toBe(5);
    expect(provItems[0]!.provider_total_tokens).toBe(125);

    // 3. group_by=credential with ?since= excludes day1 (cred_2 disappears, cred_1 sums 5)
    const byCredential = await adminRequest(
      app,
      bundle,
      'GET',
      `/admin/v1/usage/summary?group_by=credential&since=${sinceMs}`,
    );
    expect(byCredential.status).toBe(200);
    const credItems = (byCredential.json.data as { items: Array<Record<string, unknown>> }).items;
    expect(credItems).toHaveLength(1);
    expect(credItems[0]!.credential_id).toBe('cred_1');
    expect(credItems[0]!.attempts_count).toBe(5);
    expect(credItems[0]!.provider_total_tokens).toBe(125);

    // 4. group_by=model with ?since= excludes fast-old
    const byModel = await adminRequest(
      app,
      bundle,
      'GET',
      `/admin/v1/usage/summary?group_by=model&since=${sinceMs}`,
    );
    expect(byModel.status).toBe(200);
    const modelItems = (byModel.json.data as { items: Array<Record<string, unknown>> }).items;
    expect(modelItems).toHaveLength(1);
    expect(modelItems[0]!.model_group_public_id).toBe('fast-new');
    expect(modelItems[0]!.attempts_count).toBe(2);
    expect(modelItems[0]!.success_count).toBe(1);
    expect(modelItems[0]!.failure_count).toBe(1);

    // Unfiltered still returns all rows
    const unfiltered = await adminRequest(app, bundle, 'GET', '/admin/v1/usage/summary?group_by=provider');
    expect(
      ((unfiltered.json.data as { items: Array<Record<string, unknown>> }).items).length,
    ).toBe(2);
  });

  it('Task 2: returns explicit non-mutating unsupported result for generic_http provider & credential tests without degrading health, circuit, or raising alerts', async () => {
    const bundle = await createTestEnv();
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });

    const created = await adminRequest(app, bundle, 'POST', '/admin/v1/providers', {
      name: 'CustomHttpSvc',
      base_url: 'https://custom.example.com',
      adapter_type: 'generic_http',
      auth_type: 'custom_header',
      auth_header_name: 'x-api-key',
    });
    expect(created.status).toBe(201);
    const providerId = String((created.json.data as Record<string, unknown>).id);

    // Test without any credential added -> explicit unsupported, non-mutating
    const testNoCred = await adminRequest(
      app,
      bundle,
      'POST',
      `/admin/v1/providers/${providerId}/test`,
    );
    expect(testNoCred.status).toBe(200);
    expect(testNoCred.json.data).toMatchObject({
      ok: false,
      supported: false,
      outcome: 'unsupported',
      latency_ms: 0,
    });
    expect(mockFetch.calls).toHaveLength(0);

    // Add a credential and pre-populate circuit/failure state to confirm testing neither alters nor worsens it
    const credCreate = await adminRequest(
      app,
      bundle,
      'POST',
      `/admin/v1/providers/${providerId}/credentials`,
      { label: 'gen-key', secret: 'secret-token-value-1234' },
    );
    expect(credCreate.status).toBe(201);
    const credId = String((credCreate.json.data as Record<string, unknown>).id);

    const openUntil = Date.now() + 120_000;
    const failureAt = Date.now() - 5_000;
    await bundle.db
      .prepare(
        `UPDATE providers SET
          health_status = 'unknown',
          consecutive_failures = 2,
          circuit_open_until = ?,
          last_error_code = 'prior_runtime_err',
          last_health_check_at = NULL,
          last_failure_at = ?
         WHERE id = ?`,
      )
      .bind(openUntil, failureAt, providerId)
      .run();

    const pTest = await adminRequest(app, bundle, 'POST', `/admin/v1/providers/${providerId}/test`);
    expect(pTest.status).toBe(200);
    expect(pTest.json.data).toMatchObject({
      ok: false,
      supported: false,
      outcome: 'unsupported',
      latency_ms: 0,
    });
    expect(mockFetch.calls).toHaveLength(0);

    const provRow = await new ProvidersRepository(bundle.db).findById(providerId);
    expect(provRow?.health_status).toBe('unknown');
    expect(provRow?.consecutive_failures).toBe(2);
    expect(provRow?.circuit_open_until).toBe(openUntil);
    expect(provRow?.last_error_code).toBe('prior_runtime_err');
    expect(provRow?.last_health_check_at).toBeNull();
    expect(provRow?.last_failure_at).toBe(failureAt);

    // Testing generic_http credential is likewise non-mutating and alert-free
    const cTest = await adminRequest(app, bundle, 'POST', `/admin/v1/credentials/${credId}/test`);
    expect(cTest.status).toBe(200);
    expect(cTest.json.data).toMatchObject({
      ok: false,
      supported: false,
      outcome: 'unsupported',
      latency_ms: 0,
    });
    expect(mockFetch.calls).toHaveLength(0);

    const credRow = await new CredentialsRepository(bundle.db).findById(credId);
    expect(credRow?.health_status).toBe('unknown');
    expect(credRow?.consecutive_failures).toBe(0);
    expect(credRow?.last_error_code).toBeNull();
    expect(credRow?.last_tested_at).toBeNull();

    const alertsCount = await bundle.db
      .prepare('SELECT COUNT(*) AS cnt FROM alert_events')
      .first<{ cnt: number }>();
    expect(Number(alertsCount?.cnt ?? -1)).toBe(0);
  });

  it('Task 3: classifies 503, network timeout, network error, 429, and 401/403 credential tests accurately without invalidating credentials on transient failures', async () => {
    const bundle = await createTestEnv();
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });

    const pRes = await adminRequest(app, bundle, 'POST', '/admin/v1/providers', {
      name: 'OpenAI-Custom',
      base_url: 'https://api.example.com/v1',
      adapter_type: 'openai_compatible',
      auth_type: 'bearer',
    });
    expect(pRes.status).toBe(201);
    const providerId = String((pRes.json.data as Record<string, unknown>).id);

    const cRes = await adminRequest(
      app,
      bundle,
      'POST',
      `/admin/v1/providers/${providerId}/credentials`,
      { label: 'primary-key', secret: 'sk-test-credential-secret-123456' },
    );
    expect(cRes.status).toBe(201);
    const credId = String((cRes.json.data as Record<string, unknown>).id);

    const credsRepo = new CredentialsRepository(bundle.db);

    // 1. 503 upstream failure -> 'upstream_unavailable', health_status = 'degraded', still routing-eligible, no credential_invalid alert
    mockFetch.enqueue(() => jsonResponse({ error: { message: 'Overloaded' } }, 503));
    const res503 = await adminRequest(app, bundle, 'POST', `/admin/v1/credentials/${credId}/test`);
    expect(res503.status).toBe(200);
    expect(res503.json.data).toMatchObject({
      ok: false,
      supported: true,
      outcome: 'upstream_unavailable',
      provider_status: 503,
    });
    let cred = (res503.json.data as { credential: Record<string, unknown> }).credential;
    expect(cred.health_status).toBe('degraded');
    expect(cred.last_error_code).toBe('http_503');
    expect((await credsRepo.listEligibleByProviders([providerId], Date.now())).map((c) => c.id)).toEqual([
      credId,
    ]);

    // 2. Network timeout (TimeoutError) -> 'timeout', health_status = 'degraded', NOT 'invalid'
    mockFetch.enqueue(() => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    });
    const resTimeout = await adminRequest(app, bundle, 'POST', `/admin/v1/credentials/${credId}/test`);
    expect(resTimeout.status).toBe(200);
    expect(resTimeout.json.data).toMatchObject({
      ok: false,
      supported: true,
      outcome: 'timeout',
    });
    cred = (resTimeout.json.data as { credential: Record<string, unknown> }).credential;
    expect(cred.health_status).toBe('degraded');
    expect(cred.last_error_code).toBe('provider_timeout');

    // 3. Generic network error -> 'network_error', health_status = 'degraded', NOT 'invalid'
    mockFetch.enqueue(() => {
      throw new TypeError('fetch failed: DNS resolution error');
    });
    const resNetErr = await adminRequest(app, bundle, 'POST', `/admin/v1/credentials/${credId}/test`);
    expect(resNetErr.status).toBe(200);
    expect(resNetErr.json.data).toMatchObject({
      ok: false,
      supported: true,
      outcome: 'network_error',
    });
    cred = (resNetErr.json.data as { credential: Record<string, unknown> }).credential;
    expect(cred.health_status).toBe('degraded');
    expect(cred.last_error_code).toBe('network_error');

    // 4. 429 rate limit with Retry-After -> 'rate_limited', health_status = 'cooldown', NOT 'invalid'
    mockFetch.enqueue(
      () =>
        new Response(JSON.stringify({ error: { message: 'Slow down' } }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '45' },
        }),
    );
    const res429 = await adminRequest(app, bundle, 'POST', `/admin/v1/credentials/${credId}/test`);
    expect(res429.status).toBe(200);
    expect(res429.json.data).toMatchObject({
      ok: false,
      supported: true,
      outcome: 'rate_limited',
      provider_status: 429,
      retry_after_seconds: 45,
    });
    cred = (res429.json.data as { credential: Record<string, unknown> }).credential;
    expect(cred.health_status).toBe('cooldown');
    expect(cred.last_error_code).toBe('rate_limited');
    expect(Number(cred.cooldown_until)).toBeGreaterThan(Date.now() + 30_000);

    // Ensure ZERO credential_invalid alerts have been emitted before any 401/403
    const invalidAlertsBefore = await bundle.db
      .prepare("SELECT COUNT(*) AS cnt FROM alert_events WHERE type = 'credential_invalid'")
      .first<{ cnt: number }>();
    expect(Number(invalidAlertsBefore?.cnt ?? -1)).toBe(0);

    // 5. 401 and 403 authentication failures -> 'auth_failed', health_status = 'invalid', critical alert
    mockFetch.enqueue(() => jsonResponse({ error: { message: 'Invalid API key' } }, 401));
    const res401 = await adminRequest(app, bundle, 'POST', `/admin/v1/credentials/${credId}/test`);
    expect(res401.status).toBe(200);
    expect(res401.json.data).toMatchObject({
      ok: false,
      supported: true,
      outcome: 'auth_failed',
      provider_status: 401,
    });
    cred = (res401.json.data as { credential: Record<string, unknown> }).credential;
    expect(cred.health_status).toBe('invalid');

    mockFetch.enqueue(() => jsonResponse({ error: { message: 'Forbidden' } }, 403));
    const res403 = await adminRequest(app, bundle, 'POST', `/admin/v1/credentials/${credId}/test`);
    expect(res403.status).toBe(200);
    expect(res403.json.data).toMatchObject({
      ok: false,
      supported: true,
      outcome: 'auth_failed',
      provider_status: 403,
    });
    cred = (res403.json.data as { credential: Record<string, unknown> }).credential;
    expect(cred.health_status).toBe('invalid');

    const invalidAlertsAfter = await bundle.db
      .prepare("SELECT COUNT(*) AS cnt FROM alert_events WHERE type = 'credential_invalid'")
      .first<{ cnt: number }>();
    expect(Number(invalidAlertsAfter?.cnt ?? 0)).toBeGreaterThanOrEqual(1);

    // Confirm an already-invalid credential stays invalid on a subsequent transient 503
    mockFetch.enqueue(() => jsonResponse({ error: { message: 'Busy' } }, 503));
    const res503WhileInvalid = await adminRequest(
      app,
      bundle,
      'POST',
      `/admin/v1/credentials/${credId}/test`,
    );
    expect((res503WhileInvalid.json.data as { credential: Record<string, unknown> }).credential.health_status).toBe(
      'invalid',
    );
  });

  it('Task 4: paginates usage_events and audit_events with stable composite (created_at, id) cursors across same-millisecond ties', async () => {
    const bundle = await createTestEnv();
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });

    const tSame = 1_765_400_000_000;
    const tNewer = tSame + 100;
    const tOlder = tSame - 100;

    // 4 items (exact multiple of limit=2) and then 5th item to verify exact-page vs remainder boundary
    const usageSeeds: Array<[string, number]> = [
      ['ue_05_newer', tNewer],
      ['ue_04_tie_d', tSame],
      ['ue_03_tie_c', tSame],
      ['ue_02_tie_b', tSame],
      ['ue_01_older', tOlder],
    ];
    for (const [id, ts] of usageSeeds) {
      await bundle.db
        .prepare(
          `INSERT INTO usage_events (
            id, request_id, attempt_no, client_id, provider_id, credential_id,
            model_group_public_id, model_upstream_id, status, http_status, error_code,
            retryable, input_tokens, output_tokens, total_tokens, token_source,
            duration_ms, created_at
          ) VALUES (?, 'req_t', 1, 'cli_1', 'prov_1', 'cred_1', 'fast', 'up-1', 'success', 200, NULL, 0, 1, 1, 2, 'provider_reported', 5, ?)`,
        )
        .bind(id, ts)
        .run();
    }

    const collectAllPages = async (basePath: string) => {
      const seenIds: string[] = [];
      let cursor: string | null = null;
      const cursors: string[] = [];
      for (let guard = 0; guard < 10; guard += 1) {
        const url = cursor ? `${basePath}&cursor=${encodeURIComponent(cursor)}` : basePath;
        const res = await adminRequest(app, bundle, 'GET', url);
        expect(res.status).toBe(200);
        const page = res.json.data as {
          items: Array<{ id: string; created_at: number }>;
          next_cursor: string | null;
        };
        for (const item of page.items) {
          seenIds.push(item.id);
        }
        if (page.next_cursor === null) break;
        cursors.push(page.next_cursor);
        cursor = page.next_cursor;
      }
      return { seenIds, cursors };
    };

    const usagePaged = await collectAllPages('/admin/v1/usage/events?limit=2');
    expect(usagePaged.seenIds).toEqual([
      'ue_05_newer',
      'ue_04_tie_d',
      'ue_03_tie_c',
      'ue_02_tie_b',
      'ue_01_older',
    ]);
    expect(new Set(usagePaged.seenIds).size).toBe(5);
    expect(usagePaged.cursors[0]).toBe(`${tSame}:ue_04_tie_d`);
    expect(usagePaged.cursors[1]).toBe(`${tSame}:ue_02_tie_b`);

    // Exact-multiple termination (delete oldest row -> 4 rows, limit=2 -> page 2 returns next_cursor: null)
    await bundle.db.prepare("DELETE FROM usage_events WHERE id = 'ue_01_older'").run();
    const p1Exact = await adminRequest(app, bundle, 'GET', '/admin/v1/usage/events?limit=2');
    const c1 = (p1Exact.json.data as { next_cursor: string | null }).next_cursor;
    expect(c1).toBe(`${tSame}:ue_04_tie_d`);
    const p2Exact = await adminRequest(
      app,
      bundle,
      'GET',
      `/admin/v1/usage/events?limit=2&cursor=${encodeURIComponent(c1!)}`,
    );
    expect((p2Exact.json.data as { items: unknown[]; next_cursor: string | null }).items).toHaveLength(2);
    expect((p2Exact.json.data as { next_cursor: string | null }).next_cursor).toBeNull();

    // Same-millisecond tie pagination for audit_events
    const auditSeeds: Array<[string, number]> = [
      ['aud_05_newer', tNewer],
      ['aud_04_tie_d', tSame],
      ['aud_03_tie_c', tSame],
      ['aud_02_tie_b', tSame],
      ['aud_01_older', tOlder],
    ];
    for (const [id, ts] of auditSeeds) {
      await bundle.db
        .prepare(
          `INSERT INTO audit_events (id, actor, action, resource_type, resource_id, safe_metadata_json, created_at)
           VALUES (?, 'owner', 'key.update', 'gateway_client', 'k1', '{}', ?)`,
        )
        .bind(id, ts)
        .run();
    }

    const auditPaged = await collectAllPages('/admin/v1/audit?limit=2');
    expect(auditPaged.seenIds).toEqual([
      'aud_05_newer',
      'aud_04_tie_d',
      'aud_03_tie_c',
      'aud_02_tie_b',
      'aud_01_older',
    ]);
    expect(new Set(auditPaged.seenIds).size).toBe(5);
    expect(auditPaged.cursors[0]).toBe(`${tSame}:aud_04_tie_d`);
    expect(auditPaged.cursors[1]).toBe(`${tSame}:aud_02_tie_b`);

    // Malformed composite cursors return 422, while legacy numeric timestamp cursor remains supported
    const badCursor1 = await adminRequest(app, bundle, 'GET', '/admin/v1/audit?cursor=bad_value');
    expect(badCursor1.status).toBe(422);
    const badCursor2 = await adminRequest(app, bundle, 'GET', '/admin/v1/audit?cursor=12345:');
    expect(badCursor2.status).toBe(422);
    const legacyCursor = await adminRequest(app, bundle, 'GET', `/admin/v1/audit?cursor=${tSame}&limit=10`);
    expect(legacyCursor.status).toBe(200);
    expect((legacyCursor.json.data as { items: Array<{ id: string }> }).items.map((r) => r.id)).toEqual([
      'aud_01_older',
    ]);
  });

  it('Task 5: exposes GET /requests, PATCH /keys/:id, POST /providers/:id/reset-health, Provider last_failure_at, and Hosting worker_subrequests_daily while preserving Stage 0-4 compatibility', async () => {
    const bundle = await createTestEnv({
      CF_ANALYTICS_TOKEN: 'cf-test-token',
      CF_ACCOUNT_ID: 'cf-test-account',
    });
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });

    // 1. Provider + last_failure_at + POST /providers/:id/reset-health
    const pCreate = await adminRequest(app, bundle, 'POST', '/admin/v1/providers', {
      name: 'ResettableProv',
      base_url: 'https://api.example.com/v1',
      adapter_type: 'openai_compatible',
      auth_type: 'bearer',
    });
    expect(pCreate.status).toBe(201);
    const provId = String((pCreate.json.data as Record<string, unknown>).id);
    expect((pCreate.json.data as Record<string, unknown>).last_failure_at).toBeNull();

    const failTime = Date.now() - 1000;
    const providersRepo = new ProvidersRepository(bundle.db);
    await providersRepo.recordFailureAtomic(provId, {
      now: failTime,
      windowMs: 300_000,
      threshold: 1,
      circuitCooldownMs: 300_000,
      maxCircuitCooldownMs: 86_400_000,
      errorCode: 'provider_error',
    });

    const pGet = await adminRequest(app, bundle, 'GET', `/admin/v1/providers/${provId}`);
    expect(pGet.status).toBe(200);
    expect(pGet.json.data).toMatchObject({
      health_status: 'cooldown',
      consecutive_failures: 1,
      last_failure_at: failTime,
      last_error_code: 'provider_error',
    });
    expect(Number((pGet.json.data as Record<string, unknown>).circuit_open_until)).toBeGreaterThan(
      failTime,
    );

    const pReset = await adminRequest(
      app,
      bundle,
      'POST',
      `/admin/v1/providers/${provId}/reset-health`,
    );
    expect(pReset.status).toBe(200);
    expect(pReset.json.data).toMatchObject({
      id: provId,
      health_status: 'unknown',
      consecutive_failures: 0,
      circuit_open_until: null,
      last_error_code: null,
      last_failure_at: null,
    });

    const resetUnknown = await adminRequest(
      app,
      bundle,
      'POST',
      '/admin/v1/providers/prov_missing/reset-health',
    );
    expect(resetUnknown.status).toBe(404);

    // 2. PATCH /admin/v1/keys/:id (edit label, rate_limit_per_min, enabled, reject re-enabling revoked keys)
    const kCreate = await adminRequest(app, bundle, 'POST', '/admin/v1/keys', {
      label: 'initial-phone',
      rate_limit_per_min: 30,
    });
    expect(kCreate.status).toBe(201);
    const keyData = kCreate.json.data as { id: string; key: string };
    const keyId = keyData.id;
    const keySecret = keyData.key;

    const kPatchInvalid = await adminRequest(app, bundle, 'PATCH', `/admin/v1/keys/${keyId}`, {});
    expect(kPatchInvalid.status).toBe(422);

    const kPatch = await adminRequest(app, bundle, 'PATCH', `/admin/v1/keys/${keyId}`, {
      label: 'renamed-phone',
      rate_limit_per_min: null,
      enabled: false,
    });
    expect(kPatch.status).toBe(200);
    expect(kPatch.json.data).toMatchObject({
      id: keyId,
      label: 'renamed-phone',
      enabled: false,
      rate_limit_per_min: null,
      revoked_at: null,
    });
    expect(JSON.stringify(kPatch.json)).not.toContain('key_hash');

    // Disabled key is rejected on gateway immediately
    const gwDisabled = await app.request(
      '/v1/models',
      { headers: { authorization: `Bearer ${keySecret}` } },
      bundle.env,
      bundle.ctx,
    );
    expect(gwDisabled.status).toBe(401);

    // Re-enable non-revoked key restores gateway access
    const kReenable = await adminRequest(app, bundle, 'PATCH', `/admin/v1/keys/${keyId}`, {
      enabled: true,
      rate_limit_per_min: 120,
    });
    expect(kReenable.status).toBe(200);
    expect(kReenable.json.data).toMatchObject({ enabled: true, rate_limit_per_min: 120 });

    const gwEnabled = await app.request(
      '/v1/models',
      { headers: { authorization: `Bearer ${keySecret}` } },
      bundle.env,
      bundle.ctx,
    );
    expect(gwEnabled.status).toBe(200);

    // Revoking permanently forbids re-enabling via PATCH
    const kRevoke = await adminRequest(app, bundle, 'POST', `/admin/v1/keys/${keyId}/revoke`);
    expect(kRevoke.status).toBe(200);
    const kEnableRevoked = await adminRequest(app, bundle, 'PATCH', `/admin/v1/keys/${keyId}`, {
      enabled: true,
    });
    expect(kEnableRevoked.status).toBe(409);

    // 3. GET /admin/v1/requests (paginated gateway_requests with composite cursor + filters)
    const reqTsSame = Date.UTC(2026, 11, 10, 12, 0, 0);
    const reqRows = [
      ['req_04', keyId, 'auto', 'fast-a', 'success', 200, 1, null, 45, reqTsSame + 50],
      ['req_03', keyId, 'fast-a', 'fast-a', 'provider_error', 502, 2, 'provider_error', 120, reqTsSame],
      ['req_02', 'other_client', 'auto', 'fast-b', 'success', 200, 1, null, 30, reqTsSame],
      ['req_01', keyId, 'missing', null, 'client_error', 404, 0, 'model_not_found', 5, reqTsSame - 1000],
    ] as const;

    for (const [id, cid, mReq, mRes, st, httpSt, att, errCd, dur, createdAt] of reqRows) {
      await bundle.db
        .prepare(
          `INSERT INTO gateway_requests (
            id, client_id, model_requested, model_resolved, status,
            http_status, attempts, error_code, duration_ms, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(id, cid, mReq, mRes, st, httpSt, att, errCd, dur, createdAt)
        .run();
    }

    const rPage1 = await adminRequest(app, bundle, 'GET', '/admin/v1/requests?limit=2');
    expect(rPage1.status).toBe(200);
    const rp1 = rPage1.json.data as { items: Array<Record<string, unknown>>; next_cursor: string | null };
    expect(rp1.items.map((r) => r.request_id)).toEqual(['req_04', 'req_03']);
    expect(rp1.next_cursor).toBe(`${reqTsSame}:req_03`);

    const rPage2 = await adminRequest(
      app,
      bundle,
      'GET',
      `/admin/v1/requests?limit=2&cursor=${encodeURIComponent(rp1.next_cursor!)}`,
    );
    expect(rPage2.status).toBe(200);
    const rp2 = rPage2.json.data as { items: Array<Record<string, unknown>>; next_cursor: string | null };
    expect(rp2.items.map((r) => r.request_id)).toEqual(['req_02', 'req_01']);
    expect(rp2.next_cursor).toBeNull();

    const rFiltered = await adminRequest(
      app,
      bundle,
      'GET',
      `/admin/v1/requests?status=success&client_id=${keyId}&model=fast-a&since=${reqTsSame}`,
    );
    expect(rFiltered.status).toBe(200);
    expect(
      (rFiltered.json.data as { items: Array<Record<string, unknown>> }).items.map((r) => r.request_id),
    ).toEqual(['req_04']);

    const rBadStatus = await adminRequest(app, bundle, 'GET', '/admin/v1/requests?status=invalid_x');
    expect(rBadStatus.status).toBe(422);

    // 4. Hosting worker_subrequests_daily + Dashboard Stage 0-4 backward compatibility
    mockFetch.enqueue(() =>
      jsonResponse({
        data: {
          viewer: {
            accounts: [
              {
                workersInvocationsAdaptive: [
                  {
                    sum: { requests: 1200, errors: 3, subrequests: 456 },
                    quantiles: { cpuTimeP50: 1400 },
                  },
                ],
              },
            ],
          },
        },
      }),
    );

    const refresh = await adminRequest(app, bundle, 'POST', '/admin/v1/hosting/refresh');
    expect(refresh.status).toBe(200);
    const refreshPayload = refresh.json.data as {
      refresh: { updated: boolean };
      report: Record<string, unknown>;
    };
    expect(refreshPayload.refresh.updated).toBe(true);
    expect(refreshPayload.report.worker_subrequests_daily).toMatchObject({ value: 456 });

    const hosting = await adminRequest(app, bundle, 'GET', '/admin/v1/hosting');
    expect(hosting.status).toBe(200);
    const hData = hosting.json.data as Record<string, unknown>;
    expect(hData.worker_subrequests_daily).toMatchObject({
      value: 456,
      unit: 'subrequests',
      source: 'cloudflare_api',
      status: 'cloudflare_reported',
      coverage: 'account_wide',
      period: 'day',
      stale: false,
    });
    expect(hData.worker_requests).toMatchObject({ value: 1200, status: 'cloudflare_reported' });

    const dashboard = await adminRequest(app, bundle, 'GET', '/admin/v1/dashboard');
    expect(dashboard.status).toBe(200);
    const dashData = dashboard.json.data as {
      gateway_base_url: string;
      providers: Array<Record<string, unknown>>;
      keys: Array<Record<string, unknown>>;
      recent_requests: Array<Record<string, unknown>>;
      hosting: Record<string, unknown>;
    };
    expect(dashData.gateway_base_url).toBe('https://relaynest-test.example.workers.dev/v1');
    expect(dashData.providers[0]).toHaveProperty('last_failure_at');
    expect(dashData.hosting.worker_subrequests_daily).toMatchObject({ value: 456 });
    expect(dashData.recent_requests.length).toBeGreaterThanOrEqual(4);
  });
});
