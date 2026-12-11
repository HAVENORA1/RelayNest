import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { InMemoryIpLimiter } from '../src/services/rate-limit.service';
import {
  assertSafeId,
  assertSafeUtcDate,
  CleanupTracker,
  deleteRowsByExactIds,
  EXPECTED_STAGING_D1_NAME,
  EXPECTED_STAGING_D1_UUID,
  PacedAdminClient,
  redactSecrets,
  verifyLiveStagingPreflightGate,
  type D1Executor,
  type HttpTransport,
} from '../scripts/phase1b-staging/common';
import { runJobCAdminTests } from '../scripts/phase1b-staging/job-c-admin';
import { runJobDProviderTests } from '../scripts/phase1b-staging/job-d-provider';
import { runJobED1BudgetTests } from '../scripts/phase1b-staging/job-e-d1-budget';
import { MockFetchController, jsonResponse, sseResponse } from './helpers/mock-fetch';
import { createTestEnv, TEST_ADMIN_TOKEN, type TestEnvBundle } from './helpers/test-env';

function createAppTransport(
  app: ReturnType<typeof createApp>,
  bundle: TestEnvBundle,
): HttpTransport {
  return {
    async request(url: string, init: RequestInit) {
      const parsed = new URL(url);
      const pathAndQuery = `${parsed.pathname}${parsed.search}`;
      const waitPromises: Promise<unknown>[] = [];
      const reqCtx: ExecutionContext = {
        waitUntil(promise: Promise<unknown>) {
          waitPromises.push(promise);
        },
        passThroughOnException() {},
        props: {},
      } as ExecutionContext;
      const headers = new Headers(init.headers);
      if (!headers.has('cf-connecting-ip')) {
        headers.set('cf-connecting-ip', '198.51.100.42');
      }
      const res = await app.request(pathAndQuery, { ...init, headers }, bundle.env, reqCtx);
      const text = await res.text();
      await Promise.allSettled(waitPromises);
      let json: Record<string, unknown> | null = null;
      try {
        json = JSON.parse(text) as Record<string, unknown>;
      } catch {
        json = null;
      }
      return { status: res.status, headers: res.headers, text, json };
    },
  };
}

function createSqliteD1Executor(
  bundle: TestEnvBundle,
  identity = { name: EXPECTED_STAGING_D1_NAME, uuid: EXPECTED_STAGING_D1_UUID },
): D1Executor {
  return {
    async query<T extends Record<string, unknown>>(sql: string): Promise<T[]> {
      const rows = bundle.db.db.prepare(sql).all();
      return rows as unknown as T[];
    },
    async execute(sql: string): Promise<void> {
      bundle.db.db.exec(sql);
    },
    async verifyDatabaseIdentity(expectedName: string, expectedUuid: string): Promise<void> {
      if (identity.name !== expectedName || identity.uuid !== expectedUuid) {
        throw new Error('Cloudflare D1 database identity mismatch; aborting fail-closed.');
      }
    },
  };
}

function installStagingMockResponses(mockFetch: MockFetchController): void {
  mockFetch.setDefault((input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    if (url.includes('nonexistent-p1b-probe.invalid')) {
      return Promise.reject(new TypeError('DNS resolution failed for .invalid host'));
    }
    if (url.includes('/s/401')) {
      return jsonResponse({ error: { message: 'Invalid API key' } }, 401);
    }
    if (url.includes('/s/403-json')) {
      return jsonResponse({ error: { message: 'Account permission denied' } }, 403);
    }
    if (url.includes('/s/403-waf')) {
      return new Response('<html><title>Attention Required! | Cloudflare</title></html>', {
        status: 403,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }
    if (url.includes('/s/429')) {
      return jsonResponse(
        { error: { message: 'Rate limit exceeded' } },
        429,
        { 'retry-after': '45' },
      );
    }
    if (url.includes('/s/503')) {
      return jsonResponse({ error: { message: 'Upstream temporarily unavailable' } }, 503);
    }
    if (url.includes('/s/timeout')) {
      return new Promise<Response>((_resolve, reject) => {
        if (init?.signal?.aborted) {
          reject(new DOMException('The operation was aborted', 'AbortError'));
          return;
        }
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted', 'AbortError'));
        });
      });
    }
    if (url.includes('/s/sse') || (url.includes('/s/ok') && typeof init?.body === 'string' && init.body.includes('"stream":true'))) {
      return sseResponse([
        'data: {"id":"chatcmpl-p1b","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"}}]}\n\n',
        'data: {"id":"chatcmpl-p1b","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":2,"total_tokens":6}}\n\n',
        'data: [DONE]\n\n',
      ]);
    }
    if (url.includes('/s/ok')) {
      return jsonResponse({
        id: 'chatcmpl-p1b-ok',
        object: 'chat.completion',
        choices: [
          { index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      });
    }
    throw new Error(`Unexpected upstream fetch URL in staging harness test: ${url}`);
  });
}

function tableCount(bundle: TestEnvBundle, table: string): number {
  const row = bundle.db.db.prepare(`SELECT COUNT(*) AS cnt FROM ${table};`).get() as { cnt: number };
  return Number(row.cnt);
}

describe('Phase 1B Staging Verification Harness — Safety & Runner Regression Suite', () => {
  const mockFetch = new MockFetchController();

  beforeEach(() => {
    mockFetch.install();
    mockFetch.reset();
  });

  afterEach(() => {
    mockFetch.restore();
  });

  it('redacts rn_, rna_, provider keys, Bearer headers, and custom secrets', () => {
    const raw =
      'Bearer rna_secret_token_9999 failed key=rn_gateway_12345678 prov=sk-live-secret-12345 gsk_groq_1234567890 AIzaSyAbCdEfGhIjKlMnOpQr custom=my-super-cf-token';
    const masked = redactSecrets(raw, ['my-super-cf-token']);
    expect(masked).not.toContain('rna_secret_token_9999');
    expect(masked).not.toContain('rn_gateway_12345678');
    expect(masked).not.toContain('sk-live-secret-12345');
    expect(masked).not.toContain('gsk_groq_1234567890');
    expect(masked).not.toContain('AIzaSyAbCdEfGhIjKlMnOpQr');
    expect(masked).not.toContain('my-super-cf-token');
  });

  it('enforces safe SQL identifiers, dates, and ID-scoped table deletion guards', async () => {
    const bundle = await createTestEnv({ ENVIRONMENT: 'staging' });
    const d1 = createSqliteD1Executor(bundle);

    expect(() => assertSafeId('prv_abc-123.test')).not.toThrow();
    expect(() => assertSafeId('abc; DROP TABLE providers;')).toThrow();
    expect(() => assertSafeId('row_*')).toThrow();
    expect(() => assertSafeUtcDate('1999-12-10')).not.toThrow();
    expect(() => assertSafeUtcDate('1999-12-10 OR 1=1')).toThrow();

    await expect(deleteRowsByExactIds(d1, 'settings', 'key', ['plan.d1'])).rejects.toThrow(
      /non-allowlisted table/i,
    );

    bundle.db.db.exec(`
      INSERT INTO gateway_clients (id, label, key_prefix, key_last4, key_hash, enabled, created_at)
      VALUES
        ('keep_id_1', 'Keep', 'rn_keep', 'eep1', 'hash_keep_1', 1, 1000),
        ('drop_id_1', 'Drop', 'rn_drop', 'rop1', 'hash_drop_1', 1, 1000);
    `);

    const deleted = await deleteRowsByExactIds(d1, 'gateway_clients', 'id', ['drop_id_1']);
    expect(deleted).toBe(1);
    expect(tableCount(bundle, 'gateway_clients')).toBe(1);
  });

  it('enforces synthetic historical dates and fails loudly if cleanup fails while running remaining steps', async () => {
    const bundle = await createTestEnv({ ENVIRONMENT: 'staging' });
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    const client = new PacedAdminClient({
      baseUrl: 'https://relaynest-staging.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      transport: createAppTransport(app, bundle),
      minIntervalMs: 0,
    });

    const executedStatements: string[] = [];
    const failingD1: D1Executor = {
      async query() {
        return [];
      },
      async execute(sql: string) {
        executedStatements.push(sql);
        if (sql.includes('DELETE FROM providers')) {
          throw new Error(`simulated D1 delete failure with secret rna_leak_test_12345678`);
        }
      },
      async verifyDatabaseIdentity() {},
    };

    const tracker = new CleanupTracker(client, failingD1);
    expect(() => tracker.trackSyntheticBudgetDate(new Date().toISOString().slice(0, 10))).toThrow(
      /strictly historical/i,
    );
    expect(() => tracker.trackSyntheticBudgetDate('1999-12-10')).not.toThrow();

    tracker.providerIds.add('prv_test_1');
    tracker.keyIds.add('key_test_1');

    await expect(tracker.cleanupAll()).rejects.toThrow(/delete_providers:.*rna_\[REDACTED\]/);
    // Must still attempt subsequent cleanup steps even after delete_providers failed
    expect(executedStatements.some((s) => s.includes('DELETE FROM gateway_clients'))).toBe(true);
    expect(executedStatements.some((s) => s.includes('DELETE FROM d1_write_budget_daily'))).toBe(true);
  });

  it('fails preflight gate on non-staging environment or D1 identity mismatch', async () => {
    const nonStagingBundle = await createTestEnv({ ENVIRONMENT: 'test' });
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    const nonStagingClient = new PacedAdminClient({
      baseUrl: 'https://relaynest-test.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      transport: createAppTransport(app, nonStagingBundle),
      minIntervalMs: 0,
    });

    await expect(
      verifyLiveStagingPreflightGate(nonStagingClient, createSqliteD1Executor(nonStagingBundle)),
    ).rejects.toThrow(/Expected staging environment/i);

    const stagingBundle = await createTestEnv({ ENVIRONMENT: 'staging' });
    const stagingClient = new PacedAdminClient({
      baseUrl: 'https://relaynest-staging.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      transport: createAppTransport(app, stagingBundle),
      minIntervalMs: 0,
    });
    const wrongD1 = createSqliteD1Executor(stagingBundle, {
      name: 'relaynest-db-production',
      uuid: '00000000-0000-0000-0000-000000000000',
    });

    await expect(verifyLiveStagingPreflightGate(stagingClient, wrongD1)).rejects.toThrow(
      /identity mismatch/i,
    );
  });

  it('runs Job C end-to-end against staging Hono app and cleans up every tracked D1 row', async () => {
    const bundle = await createTestEnv({ ENVIRONMENT: 'staging' });
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    const d1 = createSqliteD1Executor(bundle);
    const client = new PacedAdminClient({
      baseUrl: 'https://relaynest-staging.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      transport: createAppTransport(app, bundle),
      minIntervalMs: 0,
    });

    // Seed an unrelated pre-existing row that must NEVER be touched by ID-scoped cleanup
    bundle.db.db.exec(`
      UPDATE settings SET value_json = '["preexisting.example.com"]' WHERE key = 'security.provider_host_allowlist';
      INSERT INTO gateway_clients (id, label, key_prefix, key_last4, key_hash, enabled, created_at)
      VALUES ('preexisting_client_1', 'Preexisting', 'rn_pre', 'pre1', 'pre_hash_1', 1, 1000);
    `);

    const result = await runJobCAdminTests(client, d1, { enableAnalyticsRefreshTest: false });
    expect(result.analyticsRefreshExecuted).toBe(false);
    expect(result.passed).toEqual([
      'health_ok',
      'usage_summary_since_all_group_bys',
      'requests_pagination_and_filters',
      'composite_cursor_pagination',
      'key_update_and_revoked_guard',
      'provider_reset_health_and_last_failure_at',
      'generic_http_non_mutating_test',
      'hosting_worker_subrequests_daily',
    ]);

    expect(tableCount(bundle, 'providers')).toBe(0);
    expect(tableCount(bundle, 'credentials')).toBe(0);
    expect(tableCount(bundle, 'gateway_requests')).toBe(0);
    expect(tableCount(bundle, 'usage_events')).toBe(0);
    expect(tableCount(bundle, 'usage_daily')).toBe(0);
    expect(tableCount(bundle, 'hosting_metrics')).toBe(0);
    expect(tableCount(bundle, 'gateway_clients')).toBe(1);

    const allowRow = bundle.db.db
      .prepare(`SELECT value_json FROM settings WHERE key = 'security.provider_host_allowlist';`)
      .get() as { value_json: string };
    expect(JSON.parse(allowRow.value_json)).toEqual(['preexisting.example.com']);
  });

  it('rejects insecure non-HTTPS/non-443 mock URLs and executes Job D mock matrix + exact settings restore', async () => {
    const bundle = await createTestEnv({ ENVIRONMENT: 'staging' });
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    const d1 = createSqliteD1Executor(bundle);
    const client = new PacedAdminClient({
      baseUrl: 'https://relaynest-staging.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      transport: createAppTransport(app, bundle),
      minIntervalMs: 0,
    });

    await expect(
      runJobDProviderTests(client, d1, { mockBaseUrl: 'http://mock.relaynest.test' }),
    ).rejects.toThrow(/must use HTTPS/i);

    await expect(
      runJobDProviderTests(client, d1, { mockBaseUrl: 'https://mock.relaynest.test:8443' }),
    ).rejects.toThrow(/port 443/i);

    bundle.db.db.exec(`
      UPDATE settings SET value_json = '["existing.trusted.example"]' WHERE key = 'security.provider_host_allowlist';
      UPDATE settings SET value_json = '500' WHERE key = 'admin.default_rate_limit_per_min';
    `);
    const routingBefore = bundle.db.db
      .prepare(`SELECT circuit_failure_threshold, max_total_attempts FROM routing_policies LIMIT 1;`)
      .get() as { circuit_failure_threshold: number; max_total_attempts: number };
    installStagingMockResponses(mockFetch);

    const res = await runJobDProviderTests(client, d1, {
      mockBaseUrl: 'https://mock.relaynest.test',
    });

    expect(res.mockPassed).toEqual([
      '401',
      '403-json',
      '403-waf',
      '429',
      '503',
      'timeout',
      'network-error',
      'circuit_breaker_and_fallback',
      'mock_sse_stream',
    ]);
    expect(res.disposableProviders).toEqual({
      openrouter: 'SKIPPED',
      groq: 'SKIPPED',
      gemini: 'SKIPPED',
      cerebras: 'SKIPPED',
    });

    expect(tableCount(bundle, 'providers')).toBe(0);
    expect(tableCount(bundle, 'credentials')).toBe(0);
    expect(tableCount(bundle, 'fallback_groups')).toBe(0);
    expect(tableCount(bundle, 'models')).toBe(0);
    expect(tableCount(bundle, 'gateway_clients')).toBe(0);
    expect(tableCount(bundle, 'gateway_requests')).toBe(0);
    expect(tableCount(bundle, 'usage_events')).toBe(0);
    expect(tableCount(bundle, 'usage_daily')).toBe(0);

    const allowRow = bundle.db.db
      .prepare(`SELECT value_json FROM settings WHERE key = 'security.provider_host_allowlist';`)
      .get() as { value_json: string };
    expect(JSON.parse(allowRow.value_json)).toEqual(['existing.trusted.example']);

    const routingRow = bundle.db.db
      .prepare(`SELECT circuit_failure_threshold, max_total_attempts FROM routing_policies LIMIT 1;`)
      .get() as { circuit_failure_threshold: number; max_total_attempts: number };
    expect(routingRow).toEqual(routingBefore);
  });

  it('cleans up created resources and restores allowlist even when Job D aborts mid-run', async () => {
    const bundle = await createTestEnv({ ENVIRONMENT: 'staging' });
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    const d1 = createSqliteD1Executor(bundle);
    const client = new PacedAdminClient({
      baseUrl: 'https://relaynest-staging.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      transport: createAppTransport(app, bundle),
      minIntervalMs: 0,
    });

    bundle.db.db.exec(`
      UPDATE settings SET value_json = '["safe-midfail.example"]' WHERE key = 'security.provider_host_allowlist';
      UPDATE settings SET value_json = '500' WHERE key = 'admin.default_rate_limit_per_min';
    `);

    // Fail deliberately on /s/503 after /s/401../s/429 already created providers/credentials
    mockFetch.setDefault((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/s/401')) return jsonResponse({ error: { message: 'Invalid API key' } }, 401);
      if (url.includes('/s/403-json')) return jsonResponse({ error: { message: 'Forbidden' } }, 403);
      if (url.includes('/s/403-waf')) return new Response('<html>WAF</html>', { status: 403 });
      if (url.includes('/s/429')) return jsonResponse({ error: { message: 'Rate limited' } }, 429, { 'retry-after': '45' });
      // Unexpected 200 on /s/503 causes Job D assertion error (ok === false) mid-run
      return jsonResponse({ data: [] }, 200);
    });

    await expect(
      runJobDProviderTests(client, d1, { mockBaseUrl: 'https://mock.relaynest.test' }),
    ).rejects.toThrow(/503 unexpected ok\/supported/i);

    expect(tableCount(bundle, 'providers')).toBe(0);
    expect(tableCount(bundle, 'credentials')).toBe(0);
    const allowRow = bundle.db.db
      .prepare(`SELECT value_json FROM settings WHERE key = 'security.provider_host_allowlist';`)
      .get() as { value_json: string };
    expect(JSON.parse(allowRow.value_json)).toEqual(['safe-midfail.example']);
  });

  it('aborts Job E if staging D1 observed_writes >= 50000 and verifies Job E budget checks + exact restore', async () => {
    const bundle = await createTestEnv({ ENVIRONMENT: 'staging' });
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    const d1 = createSqliteD1Executor(bundle);
    const client = new PacedAdminClient({
      baseUrl: 'https://relaynest-staging.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      transport: createAppTransport(app, bundle),
      minIntervalMs: 0,
    });
    const todayUtc = new Date().toISOString().slice(0, 10);

    // Part A: High existing usage aborts fail-closed before changing settings
    bundle.db.db.exec(`
      INSERT INTO d1_write_budget_daily (utc_date, reserved_writes, observed_writes, estimated_writes, highest_stage_alert, updated_at)
      VALUES ('${todayUtc}', 0, 50000, 50000, 75, 1000);
    `);
    await expect(
      runJobED1BudgetTests(client, d1, { mockBaseUrl: 'https://mock.relaynest.test' }),
    ).rejects.toThrow(/>= 50000/);

    // Part B: Safe baseline today budget (observed_writes = 17) is preserved & restored exactly
    bundle.db.db.exec(`
      UPDATE settings SET value_json = '500' WHERE key = 'admin.default_rate_limit_per_min';
      UPDATE d1_write_budget_daily
      SET observed_writes = 17, estimated_writes = 17, highest_stage_alert = 0
      WHERE utc_date = '${todayUtc}';
    `);
    installStagingMockResponses(mockFetch);

    const res = await runJobED1BudgetTests(client, d1, {
      mockBaseUrl: 'https://mock.relaynest.test',
    });

    expect(res.passed).toEqual([
      'reservation_and_reconciliation',
      'multi_attempt_accounting',
      'heartbeat_lease_extension',
      'expired_reservation_recovery',
      'synthetic_hard_stop_503_zero_writes',
    ]);

    expect(tableCount(bundle, 'providers')).toBe(0);
    expect(tableCount(bundle, 'credentials')).toBe(0);
    expect(tableCount(bundle, 'fallback_groups')).toBe(0);
    expect(tableCount(bundle, 'models')).toBe(0);
    expect(tableCount(bundle, 'gateway_clients')).toBe(0);
    expect(tableCount(bundle, 'gateway_requests')).toBe(0);
    expect(tableCount(bundle, 'd1_write_reservations')).toBe(0);

    const syntheticRow = bundle.db.db
      .prepare(`SELECT utc_date FROM d1_write_budget_daily WHERE utc_date = '1999-12-10';`)
      .get();
    expect(syntheticRow).toBeUndefined();

    const todayRestored = bundle.db.db
      .prepare(`SELECT observed_writes, reserved_writes FROM d1_write_budget_daily WHERE utc_date = '${todayUtc}';`)
      .get() as { observed_writes: number; reserved_writes: number };
    expect(todayRestored).toEqual({ observed_writes: 17, reserved_writes: 0 });

    const guardSetting = bundle.db.db
      .prepare(`SELECT value_json FROM settings WHERE key = 'security.d1_write_guard_enabled';`)
      .get() as { value_json: string };
    expect(JSON.parse(guardSetting.value_json)).toBe(false);

    const planD1Setting = bundle.db.db
      .prepare(`SELECT value_json FROM settings WHERE key = 'plan.d1';`)
      .get() as { value_json: string };
    expect((JSON.parse(planD1Setting.value_json) as { rows_written_per_day: number }).rows_written_per_day).toBe(100000);
  });
});
