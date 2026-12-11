import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { InMemoryIpLimiter } from '../src/services/rate-limit.service';
import {
  assertHistoricalBudgetDate,
  assertSafeId,
  assertSafeUtcDate,
  CleanupTracker,
  deleteRowsByExactIds,
  detectIncompleteRuns,
  EXPECTED_STAGING_D1_NAME,
  EXPECTED_STAGING_D1_UUID,
  PacedAdminClient,
  recoverIncompleteRun,
  redactSecrets,
  type RecoveryEvidenceBundle,
  verifyLiveStagingPreflightGate,
  type D1Executor,
  type HttpTransport,
} from '../scripts/phase1b-staging/common';
import {
  auditJobAMigrationInspectionReadOnly,
  auditPreCheckoutWorkingDirectories,
  auditWorkflowSecurityPolicy,
  evaluateEncryptionKeyLifecycle,
  EXPECTED_APPLIED_MIGRATIONS,
  EXPECTED_BASELINE_COUNT_FIELDS,
  extractJobBlock,
  invalidateAdminTokenFailClosed,
  parseJobAIncompleteRunsResponse,
  parseJobASettingsResponse,
  parseJobATableCountsResponse,
  verifyHarnessCheckoutScope,
  verifyReadOnlyD1MigrationResponses,
  verifyWorkflowArtifactConsistency,
} from '../scripts/phase1b-staging/safety';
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
    expect(() => assertHistoricalBudgetDate(new Date().toISOString().slice(0, 10))).toThrow(
      /strictly historical/i,
    );
    await tracker.snapshotSyntheticBudgetDate('1999-12-10');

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
    ).rejects.toThrow(/ABORT_NO_ISOLATION/i);

    await expect(
      runJobED1BudgetTests(client, d1, {
        mockBaseUrl: 'https://mock.relaynest.test',
        isolatedStagingConfirmed: true,
      }),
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
      isolatedStagingConfirmed: true,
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

  it('blocks encryption key update when credentials appear between preflight and key gate', () => {
    const validKey = btoa('0123456789abcdef0123456789abcdef');
    expect(() =>
      evaluateEncryptionKeyLifecycle({
        preflightCredentialsCount: 0,
        liveCredentialsCount: 1,
        liveEncryptionKeyPresent: false,
        existingKeyPolicy: 'preserve_existing_key',
        writeFreezeConfirmed: true,
        isolatedDatabaseConfirmed: true,
        dedicatedKeyBase64: validKey,
      }),
    ).toThrow(/CREDENTIAL_RACE_DETECTED/);
  });

  it('protects existing encryption key and never overwrites blindly or when credentials exist', () => {
    const validKey = btoa('0123456789abcdef0123456789abcdef');

    expect(() =>
      evaluateEncryptionKeyLifecycle({
        preflightCredentialsCount: 0,
        liveCredentialsCount: 0,
        liveEncryptionKeyPresent: true,
        existingKeyPolicy: 'halt_if_existing_key',
        writeFreezeConfirmed: true,
        isolatedDatabaseConfirmed: true,
        dedicatedKeyBase64: validKey,
      }),
    ).toThrow(/EXISTING_KEY_REQUIRES_DECISION/);

    expect(
      evaluateEncryptionKeyLifecycle({
        preflightCredentialsCount: 0,
        liveCredentialsCount: 0,
        liveEncryptionKeyPresent: true,
        existingKeyPolicy: 'preserve_existing_key',
        writeFreezeConfirmed: true,
        isolatedDatabaseConfirmed: true,
        dedicatedKeyBase64: validKey,
      }),
    ).toEqual({
      action: 'KEEP_EXISTING_KEY',
      reason: expect.stringMatching(/preserved untouched/i),
    });

    expect(() =>
      evaluateEncryptionKeyLifecycle({
        preflightCredentialsCount: 2,
        liveCredentialsCount: 2,
        liveEncryptionKeyPresent: true,
        existingKeyPolicy: 'align_zero_creds_only',
        writeFreezeConfirmed: true,
        isolatedDatabaseConfirmed: true,
        dedicatedKeyBase64: validKey,
      }),
    ).toThrow(/EXISTING_CREDENTIALS_PRESENT/);

    expect(() =>
      evaluateEncryptionKeyLifecycle({
        preflightCredentialsCount: 0,
        liveCredentialsCount: 0,
        liveEncryptionKeyPresent: false,
        existingKeyPolicy: 'halt_if_existing_key',
        writeFreezeConfirmed: false,
        isolatedDatabaseConfirmed: true,
        dedicatedKeyBase64: validKey,
      }),
    ).toThrow(/STOP_NO_WRITE_FREEZE/);
  });

  it('fails explicitly on OWNER_ADMIN_TOKEN_HASH invalidation failure and exposes re-bootstrap guidance', async () => {
    await expect(
      invalidateAdminTokenFailClosed(async () => {
        throw new Error('Cloudflare Worker secret put returned 500');
      }),
    ).rejects.toThrow(/ADMIN_TOKEN_INVALIDATION_FAILED.*wrangler secret put OWNER_ADMIN_TOKEN_HASH --env staging/s);

    let capturedHash = '';
    const ok = await invalidateAdminTokenFailClosed(async (hashHex) => {
      capturedHash = hashHex;
    });
    expect(capturedHash).toMatch(/^[0-9a-f]{64}$/);
    expect(ok).toEqual({
      status: 'INVALIDATED',
      randomizedHashApplied: true,
      previousOwnerTokenDisabled: true,
    });
  });

  it('verifies Job A read-only token scope vs environment-scoped write token in workflow YAML', async () => {
    const fsMod = 'node:fs/promises';
    const fs = (await import(fsMod)) as { readFile(p: URL, enc: 'utf8'): Promise<string> };
    const wfPath = new URL('../../.github/workflows/phase1b-staging-verify.yml', import.meta.url);
    const workflowYaml = await fs.readFile(wfPath, 'utf8');

    expect(() => auditWorkflowSecurityPolicy(workflowYaml)).not.toThrow();

    const unsafeJobAYaml = workflowYaml.replace(
      'secrets.CLOUDFLARE_READONLY_API_TOKEN',
      'secrets.CLOUDFLARE_STAGING_WRITE_API_TOKEN',
    );
    expect(() => auditWorkflowSecurityPolicy(unsafeJobAYaml)).toThrow(/JOB_A_SECRET_SCOPE_VIOLATION/i);

    const failOpenYaml = `${workflowYaml}\n          pnpm exec wrangler secret put OWNER_ADMIN_TOKEN_HASH --env staging || true\n`;
    expect(() => auditWorkflowSecurityPolicy(failOpenYaml)).toThrow(/WORKFLOW_FAIL_OPEN_VIOLATION/i);
  });

  it('preserves and restores every field of a pre-existing synthetic 1999-12-10 budget row without blind deletion', async () => {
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
      UPDATE settings SET value_json = '500' WHERE key = 'admin.default_rate_limit_per_min';
      INSERT INTO d1_write_budget_daily (utc_date, reserved_writes, observed_writes, estimated_writes, highest_stage_alert, updated_at)
      VALUES ('1999-12-10', 5, 42, 44, 75, 999123456);
    `);
    installStagingMockResponses(mockFetch);

    await runJobED1BudgetTests(client, d1, {
      mockBaseUrl: 'https://mock.relaynest.test',
      isolatedStagingConfirmed: true,
    });

    const restored1999 = bundle.db.db
      .prepare('SELECT utc_date, reserved_writes, observed_writes, estimated_writes, highest_stage_alert, updated_at FROM d1_write_budget_daily WHERE utc_date = ?;')
      .get('1999-12-10') as Record<string, unknown>;
    expect(restored1999).toEqual({
      utc_date: '1999-12-10',
      reserved_writes: 5,
      observed_writes: 42,
      estimated_writes: 44,
      highest_stage_alert: 75,
      updated_at: 999123456,
    });
  });

  it('refuses to overwrite concurrent legitimate today budget writes during cleanup', async () => {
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

    bundle.db.db.exec(`
      INSERT INTO d1_write_budget_daily (utc_date, reserved_writes, observed_writes, estimated_writes, highest_stage_alert, updated_at)
      VALUES ('${todayUtc}', 0, 10, 10, 0, 1000);
    `);

    const tracker = new CleanupTracker(client, d1, { jobName: 'e' });
    await tracker.snapshotTodayBudget(todayUtc);
    tracker.setExpectedTodayObservedAtRestore(199);

    // Simulate legitimate concurrent gateway request arriving outside tracked harness requests
    bundle.db.db.exec(`
      INSERT INTO gateway_clients (id, label, key_prefix, key_last4, key_hash, enabled, created_at)
      VALUES ('legit_client_concurrent', 'Legit', 'rn_leg', 'leg1', 'hash_leg_1', 1, 2000);
      INSERT INTO gateway_requests (id, client_id, model_requested, model_resolved, status, http_status, attempts, error_code, duration_ms, created_at)
      VALUES ('legit_req_concurrent', 'legit_client_concurrent', 'auto', 'auto', 'success', 200, 1, NULL, 25, 2000);
      UPDATE d1_write_budget_daily SET observed_writes = 250, estimated_writes = 250 WHERE utc_date = '${todayUtc}';
    `);

    await expect(tracker.cleanupAll()).rejects.toThrow(/CONCURRENT_BUDGET_WRITES_DETECTED/);
    const afterRow = bundle.db.db
      .prepare(`SELECT observed_writes FROM d1_write_budget_daily WHERE utc_date = '${todayUtc}';`)
      .get() as { observed_writes: number };
    expect(afterRow.observed_writes).toBe(250);
  });

  it('detects abrupt-cancellation incomplete runs, preserves evidence first, requires owner auth, and never deletes by probe prefix', async () => {
    const bundle = await createTestEnv({ ENVIRONMENT: 'staging' });
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    const d1 = createSqliteD1Executor(bundle);
    const client = new PacedAdminClient({
      baseUrl: 'https://relaynest-staging.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      transport: createAppTransport(app, bundle),
      minIntervalMs: 0,
    });

    // Seed an unrelated row carrying a probe-like _p1b_ prefix that MUST NOT be deleted during recovery
    bundle.db.db.exec(`
      INSERT INTO gateway_clients (id, label, key_prefix, key_last4, key_hash, enabled, created_at)
      VALUES ('key_p1b_unrelated_keep', 'Unrelated Keep', 'rn_unr', 'keep', 'hash_unr_keep', 1, 1000);
      INSERT INTO d1_write_budget_daily (utc_date, reserved_writes, observed_writes, estimated_writes, highest_stage_alert, updated_at)
      VALUES ('1999-12-10', 1, 9, 9, 0, 555555);
    `);

    // Simulate a run that recorded its journal & created resources, then died on SIGKILL before cleanup
    const crashedTracker = new CleanupTracker(client, d1, {
      runId: 'p1b_run_sigkill_99',
      jobName: 'e',
    });
    await crashedTracker.snapshotSyntheticBudgetDate('1999-12-10');
    const provRes = await client.admin('POST', '/admin/v1/providers', {
      name: 'CrashedProbeProvider',
      base_url: 'https://api.example.com/v1',
      adapter_type: 'openai_compatible',
      auth_type: 'bearer',
    });
    const crashedProvId = String((provRes.json?.data as Record<string, unknown>).id);
    crashedTracker.providerIds.add(crashedProvId);
    bundle.db.db.exec(`
      UPDATE d1_write_budget_daily SET reserved_writes = 99, observed_writes = 77 WHERE utc_date = '1999-12-10';
    `);
    await crashedTracker.flushJournal('staging.verify.in_progress');

    // Preflight detects incomplete run and blocks new verification runs
    const incomplete = await detectIncompleteRuns(d1);
    expect(incomplete.map((r) => r.runId)).toEqual(['p1b_run_sigkill_99']);
    await expect(verifyLiveStagingPreflightGate(client, d1)).rejects.toThrow(
      /INCOMPLETE_STAGING_RUNS_DETECTED/,
    );

    // Recovery refuses without explicit owner authorization
    await expect(
      recoverIncompleteRun(client, d1, {
        targetRunId: 'p1b_run_sigkill_99',
        ownerAuthorized: false,
        preserveEvidence: () => {},
      }),
    ).rejects.toThrow(/RECOVERY_UNAUTHORIZED/);

    let capturedEvidence: RecoveryEvidenceBundle | null = null;
    await recoverIncompleteRun(client, d1, {
      targetRunId: 'p1b_run_sigkill_99',
      ownerAuthorized: true,
      preserveEvidence: (evidence) => {
        capturedEvidence = evidence;
        // Evidence MUST capture live rows BEFORE cleanup removes them
        expect(evidence.liveRows.providers.some((p) => p.id === crashedProvId)).toBe(true);
      },
    });

    expect(capturedEvidence).not.toBeNull();
    expect(tableCount(bundle, 'providers')).toBe(0);
    // Unrelated _p1b_-prefixed row MUST remain completely untouched
    const keptRow = bundle.db.db
      .prepare(`SELECT id FROM gateway_clients WHERE id = 'key_p1b_unrelated_keep';`)
      .get();
    expect(keptRow).toEqual({ id: 'key_p1b_unrelated_keep' });
    // Pre-existing 1999-12-10 row restored identically
    const restored1999 = bundle.db.db
      .prepare(`SELECT reserved_writes, observed_writes, updated_at FROM d1_write_budget_daily WHERE utc_date = '1999-12-10';`)
      .get();
    expect(restored1999).toEqual({ reserved_writes: 1, observed_writes: 9, updated_at: 555555 });
    expect(await detectIncompleteRuns(d1)).toEqual([]);
  });

  it('fails closed on harness fetch failure, untracked files, executable modes, and runtime diffs', () => {
    const backendSha = '05890f7f34627d567445b689896aa5eb5e1e4243';
    const harnessSha = 'a'.repeat(40);
    const validBase = {
      expectedBackendSha: backendSha,
      expectedHarnessSha: harnessSha,
      actualBackendSha: backendSha,
      actualHarnessSha: harnessSha,
      fetchBackendExitCode: 0,
      fetchHarnessExitCode: 0,
      isAncestorOfHarnessBranch: true,
      isDescendantOfBackendMain: true,
      untrackedFiles: [],
      changedEntries: [
        { status: 'A', mode: '100644', path: '.github/workflows/phase1b-staging-verify.yml' },
      ],
    };

    expect(() => verifyHarnessCheckoutScope(validBase)).not.toThrow();
    expect(() => verifyHarnessCheckoutScope({ ...validBase, fetchBackendExitCode: 128 })).toThrow(
      /HARNESS_FETCH_FAILED/,
    );
    expect(() => verifyHarnessCheckoutScope({ ...validBase, fetchHarnessExitCode: 1 })).toThrow(
      /HARNESS_FETCH_FAILED/,
    );
    expect(() =>
      verifyHarnessCheckoutScope({ ...validBase, untrackedFiles: ['evil.sh'] }),
    ).toThrow(/UNTRACKED_FILES_DETECTED/);
    expect(() =>
      verifyHarnessCheckoutScope({
        ...validBase,
        changedEntries: [{ status: 'A', mode: '100755', path: 'backend/scripts/phase1b-staging/cli.ts' }],
      }),
    ).toThrow(/DISALLOWED_FILE_MODE/);
    expect(() =>
      verifyHarnessCheckoutScope({
        ...validBase,
        changedEntries: [{ status: 'M', mode: '100644', path: 'backend/src/index.ts' }],
      }),
    ).toThrow(/FROZEN_SOURCE_VIOLATION/);
  });

  it('detects stale published workflow YAML relative to canonical workflow', async () => {
    const fsMod = 'node:fs/promises';
    const fs = (await import(fsMod)) as { readFile(p: URL, enc: 'utf8'): Promise<string> };
    const wfPath = new URL('../../.github/workflows/phase1b-staging-verify.yml', import.meta.url);
    const canonical = await fs.readFile(wfPath, 'utf8');

    const ok = await verifyWorkflowArtifactConsistency({
      workflowText: canonical,
      publishedWorkflowText: canonical,
    });
    expect(ok.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(ok.bytes).toBeGreaterThan(10_000);

    const staleDraft = canonical.split('\n').slice(0, 475).join('\n');
    await expect(
      verifyWorkflowArtifactConsistency({
        workflowText: canonical,
        publishedWorkflowText: staleDraft,
        expectedSha256: ok.sha256,
        expectedByteLength: ok.bytes,
      }),
    ).rejects.toThrow(/STALE_WORKFLOW_ARTIFACT/);
  });

  it('enforces pure SELECT-only D1 migration inspection in Job A and rejects wrangler d1 migrations or DDL/write SQL', async () => {
    const fsMod = 'node:fs/promises';
    const fs = (await import(fsMod)) as { readFile(p: URL, enc: 'utf8'): Promise<string> };
    const wfPath = new URL('../../.github/workflows/phase1b-staging-verify.yml', import.meta.url);
    const workflowYaml = await fs.readFile(wfPath, 'utf8');

    const jobA = extractJobBlock(workflowYaml, 'job_a_read_only_preflight');
    expect(jobA).not.toMatch(/wrangler\s+d1\s+migrations\b/i);
    expect(jobA).not.toMatch(/\bD1:(Edit|Write)\b/i);

    const commands = auditJobAMigrationInspectionReadOnly(jobA);
    expect(commands.length).toBeGreaterThanOrEqual(5);
    for (const sql of commands) {
      expect(sql.trim()).toMatch(/^SELECT\b/i);
      expect(sql).not.toMatch(/\b(CREATE|INSERT|UPDATE|DELETE|ALTER|DROP|REPLACE|TRUNCATE|ATTACH|DETACH|VACUUM)\b/i);
    }
    expect(commands.some((s) => /FROM\s+sqlite_master\b/i.test(s) && /d1_migrations/i.test(s))).toBe(true);
    expect(commands.some((s) => /FROM\s+d1_migrations\b/i.test(s))).toBe(true);

    const withMigrationsList = workflowYaml.replace(
      'echo "=== CHECK d1_migrations TABLE PRESENCE (SELECT ONLY) ==="',
      'pnpm exec wrangler d1 migrations list relaynest-db-staging --remote --env staging',
    );
    expect(() => auditWorkflowSecurityPolicy(withMigrationsList)).toThrow(
      /JOB_A_MIGRATIONS_COMMAND_VIOLATION/,
    );

    const withWriteSql = workflowYaml.replace(
      'SELECT name FROM sqlite_master WHERE type = \'table\' AND name = \'d1_migrations\';',
      'CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER);',
    );
    expect(() => auditWorkflowSecurityPolicy(withWriteSql)).toThrow(/JOB_A_D1_WRITE_SQL_VIOLATION/);

    const withStackedSql = workflowYaml.replace(
      'SELECT id, name FROM d1_migrations ORDER BY id ASC;',
      'SELECT id, name FROM d1_migrations; DROP TABLE audit_events;',
    );
    expect(() => auditWorkflowSecurityPolicy(withStackedSql)).toThrow(/JOB_A_D1_WRITE_SQL_VIOLATION/);

    const withD1EditComment = workflowYaml.replace('D1:Read', 'D1:Edit');
    expect(() => auditWorkflowSecurityPolicy(withD1EditComment)).toThrow(
      /JOB_A_READONLY_TOKEN_VIOLATION/,
    );
  });

  it('fails closed on missing table, missing/unexpected rows, local mismatch, or uncertain query results during Job A migration verification', () => {
    const validTable = [{ success: true, results: [{ name: 'd1_migrations' }] }];
    const validRows = [
      {
        success: true,
        results: EXPECTED_APPLIED_MIGRATIONS.map((name, idx) => ({ id: idx + 1, name })),
      },
    ];

    expect(
      verifyReadOnlyD1MigrationResponses({
        tableExistsResponse: validTable,
        migrationsRowsResponse: validRows,
        localMigrationFiles: [...EXPECTED_APPLIED_MIGRATIONS],
      }),
    ).toEqual([...EXPECTED_APPLIED_MIGRATIONS]);

    expect(() =>
      verifyReadOnlyD1MigrationResponses({
        tableExistsResponse: [{ success: true, results: [] }],
        migrationsRowsResponse: validRows,
      }),
    ).toThrow(/MISSING_D1_MIGRATIONS_TABLE/);

    expect(() =>
      verifyReadOnlyD1MigrationResponses({
        tableExistsResponse: [{ success: false, results: [] }],
        migrationsRowsResponse: validRows,
      }),
    ).toThrow(/UNCERTAIN_D1_RESPONSE/);

    expect(() =>
      verifyReadOnlyD1MigrationResponses({
        tableExistsResponse: validTable,
        migrationsRowsResponse: [
          {
            success: true,
            results: [
              { id: 1, name: '0001_init.sql' },
              { id: 2, name: '0002_seed_defaults.sql' },
              { id: 3, name: '0003_circuit_window.sql' },
            ],
          },
        ],
      }),
    ).toThrow(/D1_MIGRATIONS_MISMATCH/);

    expect(() =>
      verifyReadOnlyD1MigrationResponses({
        tableExistsResponse: validTable,
        migrationsRowsResponse: [
          {
            success: true,
            results: [
              ...EXPECTED_APPLIED_MIGRATIONS.map((name, idx) => ({ id: idx + 1, name })),
              { id: 5, name: '0005_accounts.sql' },
            ],
          },
        ],
      }),
    ).toThrow(/D1_MIGRATIONS_MISMATCH/);

    expect(() =>
      verifyReadOnlyD1MigrationResponses({
        tableExistsResponse: validTable,
        migrationsRowsResponse: [{ success: false, results: [] }],
      }),
    ).toThrow(/UNCERTAIN_D1_RESPONSE/);

    expect(() =>
      verifyReadOnlyD1MigrationResponses({
        tableExistsResponse: validTable,
        migrationsRowsResponse: validRows,
        localMigrationFiles: [...EXPECTED_APPLIED_MIGRATIONS, '0005_accounts.sql'],
      }),
    ).toThrow(/LOCAL_MIGRATIONS_MISMATCH/);
  });

  it('fails closed on unsuccessful, malformed, missing, negative, or duplicate Job A db_inspect D1 responses', async () => {
    const fsMod = 'node:fs/promises';
    const fs = (await import(fsMod)) as { readFile(p: URL, enc: 'utf8'): Promise<string> };

    const wfPath = new URL('../../.github/workflows/phase1b-staging-verify.yml', import.meta.url);
    const workflowYaml = await fs.readFile(wfPath, 'utf8');
    const jobA = extractJobBlock(workflowYaml, 'job_a_read_only_preflight');

    // Audit rule must forbid fail-open D1 fallback syntax in Job A
    expect(() => auditWorkflowSecurityPolicy(workflowYaml)).not.toThrow();
    const failOpenIncompleteYaml = workflowYaml.replace(
      'const batch = data[0];',
      'const rowsFallback = data?.[0]?.results || [];\n            const batch = data[0];',
    );
    expect(() => auditWorkflowSecurityPolicy(failOpenIncompleteYaml)).toThrow(
      /JOB_A_FAIL_OPEN_D1_PARSE_VIOLATION/,
    );

    const extractInlineScript = (marker: string, argName: string): string => {
      const escapedMarker = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const escapedArg = argName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`${escapedMarker}=\\$\\(node -e '([\\s\\S]*?)' "\\$${escapedArg}"\\)`);
      const match = jobA.match(re);
      if (!match?.[1]) {
        throw new Error(`Could not extract inline script for ${marker}`);
      }
      return match[1];
    };

    class ProcessExitSignal extends Error {
      constructor(public readonly code: number, public readonly stderr: string) {
        super(`EXITED_${code}: ${stderr}`);
      }
    }

    const runInline = (script: string, payload: string): string => {
      let stdout = '';
      let stderr = '';
      const mockProcess = {
        argv: ['node', payload],
        stdout: {
          write(chunk: unknown) {
            stdout += String(chunk);
            return true;
          },
        },
        exit(code = 0): never {
          throw new ProcessExitSignal(code, stderr);
        },
      };
      const mockConsole = {
        log(...args: unknown[]) {
          stdout += `${args.map(String).join(' ')}\n`;
        },
        error(...args: unknown[]) {
          stderr += `${args.map(String).join(' ')}\n`;
        },
      };
      const fn = new Function('process', 'console', script) as (
        p: typeof mockProcess,
        c: typeof mockConsole,
      ) => void;
      fn(mockProcess, mockConsole);
      return stdout;
    };

    const expectInlineFails = (script: string, payload: string): void => {
      expect(() => runInline(script, payload)).toThrow(/EXITED_1/);
    };

    const incompleteScript = extractInlineScript('INCOMPLETE_CNT', 'INCOMPLETE_JSON');
    const countsScript = extractInlineScript('BASELINE_COUNTS_LINE', 'COUNTS_JSON');
    const settingsScript = extractInlineScript('SETTINGS_JSON', 'RAW_SETTINGS_JSON');

    // 1. Unsuccessful incomplete-run query response (success !== true, multi-batch)
    for (const badPayload of [
      JSON.stringify([{ success: false, results: [] }]),
      JSON.stringify([{ results: [] }]),
      JSON.stringify([{ success: true, results: [] }, { success: true, results: [] }]),
      JSON.stringify([]),
    ]) {
      expect(() => parseJobAIncompleteRunsResponse(badPayload)).toThrow(/UNCERTAIN_D1_RESPONSE/);
      expectInlineFails(incompleteScript, badPayload);
    }

    // 2. Malformed incomplete-run JSON & malformed incomplete-run rows
    expect(() => parseJobAIncompleteRunsResponse('{not-json')).toThrow(/MALFORMED_D1_JSON/);
    expectInlineFails(incompleteScript, '{not-json');
    for (const badRowPayload of [
      JSON.stringify([{ success: true, results: [{ resource_id: 'r1', created_at: 100 }] }]),
      JSON.stringify([{ success: true, results: [{ id: 'a1', resource_id: '', created_at: 100 }] }]),
      JSON.stringify([{ success: true, results: [{ id: 'a1', resource_id: 'r1', created_at: '100' }] }]),
      JSON.stringify([{ success: true, results: [{ id: 'a1', resource_id: 'r1', created_at: -1 }] }]),
    ]) {
      expect(() => parseJobAIncompleteRunsResponse(badRowPayload)).toThrow(/MALFORMED_INCOMPLETE_RUN_ROW/);
      expectInlineFails(incompleteScript, badRowPayload);
    }

    // 3. Missing results array (on incomplete runs, counts, settings)
    for (const missingResults of [
      JSON.stringify([{ success: true }]),
      JSON.stringify([{ success: true, results: null }]),
      JSON.stringify([{ success: true, results: {} }]),
    ]) {
      expect(() => parseJobAIncompleteRunsResponse(missingResults)).toThrow(/UNCERTAIN_D1_RESPONSE/);
      expect(() => parseJobASettingsResponse(missingResults)).toThrow(/UNCERTAIN_D1_RESPONSE/);
      expect(() => parseJobATableCountsResponse(missingResults)).toThrow(/UNCERTAIN_D1_RESPONSE/);
      expectInlineFails(incompleteScript, missingResults);
      expectInlineFails(settingsScript, missingResults);
      expectInlineFails(countsScript, missingResults);
    }

    // Valid incomplete-run payloads (0 and 1 row)
    expect(parseJobAIncompleteRunsResponse(JSON.stringify([{ success: true, results: [] }]))).toEqual([]);
    expect(runInline(incompleteScript, JSON.stringify([{ success: true, results: [] }]))).toBe('0');
    expect(
      runInline(
        incompleteScript,
        JSON.stringify([{ success: true, results: [{ id: 'aud_1', resource_id: 'run_1', created_at: 1234 }] }]),
      ),
    ).toBe('1');

    // 4. Unsuccessful settings response & malformed settings JSON
    for (const badSettings of [
      JSON.stringify([{ success: false, results: [] }]),
      JSON.stringify([{ results: [{ key: 'k', value_json: '1' }] }]),
      JSON.stringify([{ success: true, results: [] }, { success: true, results: [] }]),
    ]) {
      expect(() => parseJobASettingsResponse(badSettings)).toThrow(/UNCERTAIN_D1_RESPONSE/);
      expectInlineFails(settingsScript, badSettings);
    }
    expect(() => parseJobASettingsResponse('nope')).toThrow(/MALFORMED_D1_JSON/);
    expectInlineFails(settingsScript, 'nope');

    // 5. Malformed or duplicate settings rows
    for (const badSettingsRow of [
      JSON.stringify([{ success: true, results: [{ key: '', value_json: '1' }] }]),
      JSON.stringify([{ success: true, results: [{ value_json: '1' }] }]),
      JSON.stringify([{ success: true, results: [{ key: 'k1', value_json: 123 }] }]),
      JSON.stringify([{ success: true, results: [{ key: 'k1', value_json: '{bad-json' }] }]),
      JSON.stringify([{ success: true, results: [null] }]),
    ]) {
      expect(() => parseJobASettingsResponse(badSettingsRow)).toThrow(/MALFORMED_SETTINGS_/);
      expectInlineFails(settingsScript, badSettingsRow);
    }
    const dupSettings = JSON.stringify([
      {
        success: true,
        results: [
          { key: 'plan.d1', value_json: '{"a":1}' },
          { key: 'plan.d1', value_json: '{"a":2}' },
        ],
      },
    ]);
    expect(() => parseJobASettingsResponse(dupSettings)).toThrow(/DUPLICATE_SETTINGS_KEY/);
    expectInlineFails(settingsScript, dupSettings);

    const validSettings = [
      { key: 'admin.default_rate_limit_per_min', value_json: '60' },
      { key: 'plan.d1', value_json: '{"rows_written_per_day":100000}' },
    ];
    expect(parseJobASettingsResponse(JSON.stringify([{ success: true, results: validSettings }]))).toEqual(
      validSettings,
    );
    expect(runInline(settingsScript, JSON.stringify([{ success: true, results: validSettings }]))).toBe(
      JSON.stringify(validSettings),
    );

    // 6. Unsuccessful table-count response
    for (const badCountsBatch of [
      JSON.stringify([{ success: false, results: [] }]),
      JSON.stringify([{ success: true, results: [] }]),
      JSON.stringify([{ success: true, results: [{}, {}] }]),
      JSON.stringify([{ results: [{}] }]),
    ]) {
      expect(() => parseJobATableCountsResponse(badCountsBatch)).toThrow(/UNCERTAIN_D1_RESPONSE/);
      expectInlineFails(countsScript, badCountsBatch);
    }
    expect(() => parseJobATableCountsResponse('[invalid')).toThrow(/MALFORMED_D1_JSON/);
    expectInlineFails(countsScript, '[invalid');

    const baseValidCounts = Object.fromEntries(
      EXPECTED_BASELINE_COUNT_FIELDS.map((f, idx) => [f, idx]),
    ) as Record<string, unknown>;
    expect(parseJobATableCountsResponse(JSON.stringify([{ success: true, results: [baseValidCounts] }]))).toEqual(
      baseValidCounts,
    );
    expect(
      runInline(countsScript, JSON.stringify([{ success: true, results: [baseValidCounts] }])).trim(),
    ).toBe(JSON.stringify(baseValidCounts));

    // 7. Missing count fields (check every required count field beyond credentials)
    for (const field of ['providers', 'active_reservations', 'settings', 'd1_write_budget_daily']) {
      const missingFieldRow = { ...baseValidCounts };
      delete missingFieldRow[field];
      const payload = JSON.stringify([{ success: true, results: [missingFieldRow] }]);
      expect(() => parseJobATableCountsResponse(payload)).toThrow(/INVALID_TABLE_COUNT/);
      expectInlineFails(countsScript, payload);
    }

    // 8. Non-integer or negative counts
    for (const badCountVal of [-1, 1.5, '5', null, false]) {
      const badRow = { ...baseValidCounts, providers: badCountVal };
      const payload = JSON.stringify([{ success: true, results: [badRow] }]);
      expect(() => parseJobATableCountsResponse(payload)).toThrow(/INVALID_TABLE_COUNT/);
      expectInlineFails(countsScript, payload);
    }
  });

  it('rejects any pre-checkout run step inheriting or targeting an un-checked-out working directory across all jobs', async () => {
    const fsMod = 'node:fs/promises';
    const fs = (await import(fsMod)) as { readFile(p: URL, enc: 'utf8'): Promise<string> };
    const wfPath = new URL('../../.github/workflows/phase1b-staging-verify.yml', import.meta.url);
    const workflowYaml = await fs.readFile(wfPath, 'utf8');

    expect(() => auditPreCheckoutWorkingDirectories(workflowYaml)).not.toThrow();

    // Mutate Job A Step 2 back to missing working-directory override
    const brokenJobAYaml = workflowYaml.replace(
      '      - name: Validate pinned SHA inputs fail-closed\n        shell: bash\n        working-directory: ${{ github.workspace }}',
      '      - name: Validate pinned SHA inputs fail-closed\n        shell: bash',
    );
    expect(() => auditPreCheckoutWorkingDirectories(brokenJobAYaml)).toThrow(
      /JOB_PRECHECKOUT_WORKDIR_VIOLATION.*Validate pinned SHA inputs fail-closed.*job_a_read_only_preflight/,
    );
    expect(() => auditWorkflowSecurityPolicy(brokenJobAYaml)).toThrow(
      /JOB_PRECHECKOUT_WORKDIR_VIOLATION/,
    );

    // Mutate another job (Job B) to run before checkout while inheriting backend-runtime/backend
    const brokenJobBYaml = workflowYaml.replace(
      '    steps:\n      - name: Checkout immutable backend runtime baseline (05890f7f)\n        uses: actions/checkout@v4\n        with:\n          ref: ${{ inputs.approved_backend_sha }}\n          path: backend-runtime\n\n      - name: Checkout pinned verification harness commit',
      '    steps:\n      - name: Unsafe early check in Job B\n        shell: bash\n        run: |\n          echo hi\n      - name: Checkout immutable backend runtime baseline (05890f7f)\n        uses: actions/checkout@v4\n        with:\n          ref: ${{ inputs.approved_backend_sha }}\n          path: backend-runtime\n\n      - name: Checkout pinned verification harness commit',
    );
    expect(() => auditPreCheckoutWorkingDirectories(brokenJobBYaml)).toThrow(
      /JOB_PRECHECKOUT_WORKDIR_VIOLATION.*Unsafe early check in Job B.*job_b_deploy_staging/,
    );
  });
});
