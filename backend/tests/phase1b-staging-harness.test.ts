import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { InMemoryIpLimiter } from '../src/services/rate-limit.service';
import {
  computeGatewayWorstCaseReservation,
  computeMaxHeartbeatWrites,
} from '../src/utils/d1-write-accounting';
import {
  assertHistoricalBudgetDate,
  assertSafeId,
  assertSafeUtcDate,
  CleanupTracker,
  CLOUDFLARE_KV_MIN_FUTURE_EXPIRATION_SECONDS,
  computeKvSnapshotFingerprint,
  createCloudflareKvAdapter,
  DEFAULT_KV_MAX_JOB_DURATION_SECONDS,
  DEFAULT_KV_MIN_REQUIRED_REMAINING_SECONDS,
  DEFAULT_KV_PIPELINE_MAX_DURATION_SECONDS,
  evaluateKvExpirationPreflight,
  normalizeKvExpiration,
  createStrictD1ExecutorFromRunner,
  deleteRowsByExactIds,
  detectIncompleteRuns,
  EXPECTED_STAGING_D1_NAME,
  EXPECTED_STAGING_D1_UUID,
  type KvCleanupAdapter,
  type KvValueSnapshot,
  PacedAdminClient,
  parseD1JsonBatches,
  parseRetryAfterMs,
  recoverIncompleteRun,
  redactSecrets,
  restoreAdminRateLimitWindows,
  type RecoveryEvidenceBundle,
  runJobBPostDeploySmokeCheck,
  snapshotAdminRateLimitWindows,
  verifyLiveStagingPreflightGate,
  waitForBackgroundWritesSettled,
  type D1Executor,
  type HttpTransport,
} from '../scripts/phase1b-staging/common';
import {
  auditJobAKvBaselineCapture,
  auditJobAMainHarnessWorkflowSync,
  auditJobAMigrationInspectionReadOnly,
  auditJobBAdminTokenAndRateLimitSafety,
  auditJobBKvPreflightGate,
  auditJobFAdminTokenOrdering,
  auditJobFFailClosedParsingAndParity,
  auditJobRawDiffGuard,
  auditPreCheckoutWorkingDirectories,
  auditWorkflowJobTimeouts,
  auditWorkflowSecurityPolicy,
  evaluateEncryptionKeyLifecycle,
  evaluateJobEPrecheckBudget,
  evaluateJobFKvParity,
  EXPECTED_APPLIED_MIGRATIONS,
  EXPECTED_BASELINE_COUNT_FIELDS,
  extractJobBlock,
  invalidateAdminTokenFailClosed,
  JOB_E_HARD_STOP_CAP,
  JOB_E_MAX_PEAK_RESERVE_PATH,
  JOB_E_MAX_PREEXISTING_EFFECTIVE_WRITES,
  JOB_E_RESERVE_NON_STREAM_WRITES,
  JOB_E_STREAM_UPGRADE_HEARTBEAT_WRITES,
  JOB_E_TEST_DAILY_WRITE_CAP,
  JOB_E_WORST_CASE_SETTLED_E1_WRITES,
  JOB_E_WORST_CASE_SETTLED_E2_WRITES,
  parseGitDiffRawOutput,
  parseJobAIncompleteRunsResponse,
  parseJobARoutingPoliciesResponse,
  parseJobASettingsResponse,
  parseJobATableCountsResponse,
  shouldJobFScrambleAdminToken,
  validateHarnessDiffEntries,
  verifyHarnessCheckoutScope,
  verifyJobFParityResponses,
  verifyMainHarnessWorkflowSync,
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

async function sha256TextHex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function createMemoryKvCleanupAdapter(
  kv: TestEnvBundle['kv'],
  spy?: { puts?: Array<{ key: string; entry: unknown }>; deletes?: string[] },
): KvCleanupAdapter {
  return {
    async getSnapshot(key: string): Promise<KvValueSnapshot> {
      const value = await kv.get(key, 'text');
      if (value === null) {
        return { exists: false, value: null, valueSha256: null, metadata: null, expiration: null };
      }
      const listed = await kv.list();
      const hit = listed.keys.find((k) => k.name === key);
      const valueSha256 = await sha256TextHex(value);
      return {
        exists: true,
        value,
        valueSha256,
        metadata: hit?.metadata && typeof hit.metadata === 'object' ? (hit.metadata as Record<string, unknown>) : null,
        expiration: typeof hit?.expiration === 'number' ? hit.expiration : null,
      };
    },
    async putSnapshot(key, entry) {
      spy?.puts?.push({ key, entry: structuredClone(entry) });
      const opts: KVNamespacePutOptions = {};
      if (entry.metadata !== undefined && entry.metadata !== null) {
        opts.metadata = entry.metadata;
      }
      if (entry.expiration !== undefined && entry.expiration !== null) {
        opts.expiration = entry.expiration;
      }
      await kv.put(key, entry.value, opts);
    },
    async delete(key: string) {
      spy?.deletes?.push(key);
      const prev = await kv.get(key, 'text');
      if (prev === null) return 'absent';
      await kv.delete(key);
      return 'deleted';
    },
  };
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

    const result = await runJobCAdminTests(client, d1, {
      enableAnalyticsRefreshTest: false,
      kv: createMemoryKvCleanupAdapter(bundle.kv),
    });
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
    expect(tableCount(bundle, 'audit_events')).toBe(0);
    expect(tableCount(bundle, 'alert_events')).toBe(0);
    expect(tableCount(bundle, 'quota_snapshots')).toBe(0);
    expect(tableCount(bundle, 'rate_limit_windows')).toBe(0);
    expect(tableCount(bundle, 'd1_write_reservations')).toBe(0);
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

    const kv = createMemoryKvCleanupAdapter(bundle.kv);
    await expect(
      runJobDProviderTests(client, d1, { mockBaseUrl: 'http://mock.relaynest.test', kv }),
    ).rejects.toThrow(/must use HTTPS/i);

    await expect(
      runJobDProviderTests(client, d1, { mockBaseUrl: 'https://mock.relaynest.test:8443', kv }),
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
      kv,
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
    expect(tableCount(bundle, 'audit_events')).toBe(0);
    expect(tableCount(bundle, 'alert_events')).toBe(0);
    expect(tableCount(bundle, 'quota_snapshots')).toBe(0);
    expect(tableCount(bundle, 'hosting_metrics')).toBe(0);
    expect(tableCount(bundle, 'rate_limit_windows')).toBe(0);
    expect(tableCount(bundle, 'rotation_state')).toBe(0);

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
      runJobDProviderTests(client, d1, {
        mockBaseUrl: 'https://mock.relaynest.test',
        kv: createMemoryKvCleanupAdapter(bundle.kv),
      }),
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
    const kv = createMemoryKvCleanupAdapter(bundle.kv);
    await expect(
      runJobED1BudgetTests(client, d1, { mockBaseUrl: 'https://mock.relaynest.test', kv }),
    ).rejects.toThrow(/ABORT_NO_ISOLATION/i);

    await expect(
      runJobED1BudgetTests(client, d1, {
        mockBaseUrl: 'https://mock.relaynest.test',
        isolatedStagingConfirmed: true,
        kv,
      }),
    ).rejects.toThrow(/ABORT_BUDGET_PRECHECK_EXCEEDED.*50000.*80.*300/i);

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
      kv,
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
    expect(tableCount(bundle, 'usage_events')).toBe(0);
    expect(tableCount(bundle, 'usage_daily')).toBe(0);
    expect(tableCount(bundle, 'audit_events')).toBe(0);
    expect(tableCount(bundle, 'alert_events')).toBe(0);
    expect(tableCount(bundle, 'hosting_metrics')).toBe(0);
    expect(tableCount(bundle, 'quota_snapshots')).toBe(0);
    expect(tableCount(bundle, 'rate_limit_windows')).toBe(0);
    expect(tableCount(bundle, 'rotation_state')).toBe(0);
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
      kv: createMemoryKvCleanupAdapter(bundle.kv),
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

  // =========================================================================
  // Remediation Regression Suite (Findings 1–10)
  // =========================================================================

  it('Finding 1 & 5: eliminates audit_events, alert_events, hosting_metrics, quota_snapshots, rate_limit_windows, and KV leaks while preserving pre-existing rows & keys', async () => {
    const bundle = await createTestEnv({
      ENVIRONMENT: 'staging',
      CF_ANALYTICS_TOKEN: 'cf-test-analytics-secret',
      CF_ACCOUNT_ID: 'cf-test-account-id',
    });
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    const d1 = createSqliteD1Executor(bundle);
    const kvAdapter = createMemoryKvCleanupAdapter(bundle.kv);

    const client = new PacedAdminClient({
      baseUrl: 'https://relaynest-staging.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      transport: createAppTransport(app, bundle),
      minIntervalMs: 0,
    });

    // Seed pre-existing legitimate records sharing nullable/singleton shapes and unrelated KV data
    const now = Date.now();
    await bundle.kv.put('unrelated:cache:v1', JSON.stringify({ keep: true }));
    bundle.db.db.exec(`
      UPDATE settings SET value_json = '["trusted-preexisting.example"]' WHERE key = 'security.provider_host_allowlist';
      UPDATE settings SET value_json = '500' WHERE key = 'admin.default_rate_limit_per_min';
      INSERT INTO audit_events (id, actor, action, resource_type, resource_id, safe_metadata_json, created_at)
      VALUES
        ('pre_aud_settings_null', 'owner', 'settings.update', 'settings', NULL, '{"k":"v"}', 1000),
        ('pre_aud_routing_def', 'owner', 'routing.update', 'routing_policy', 'default', '{"ok":true}', 1000);
      INSERT INTO alert_events (id, type, severity, title, detail, resource_type, resource_id, dedupe_key, created_at)
      VALUES ('pre_alert_db', 'hosting_threshold', 'warning', 'Preexisting', 'Preexisting warning', 'd1', 'relaynest-db', 'pre_dedupe_1', 1000);
      INSERT INTO hosting_metrics (id, metric_name, metric_value, unit, status, source, coverage, observed_at)
      VALUES ('pre_host_metric', 'worker_requests_daily', 12, 'count', 'locally_observed', 'manual', 'day', 1000);
      INSERT INTO rate_limit_windows (scope, window_start, expires_at, count, updated_at)
      VALUES ('admin:global', ${Math.floor(now / 60_000) * 60_000}, ${Math.floor(now / 60_000) * 60_000 + 120_000}, 3, ${now});
    `);

    mockFetch.setDefault((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://api.cloudflare.com/client/v4/graphql') {
        return jsonResponse({
          data: {
            viewer: {
              accounts: [
                {
                  workersInvocationsAdaptive: [
                    {
                      sum: { requests: 120, errors: 1, subrequests: 250 },
                      quantiles: { cpuTimeP50: 4.5 },
                    },
                  ],
                },
              ],
            },
          },
        });
      }
      if (url.includes('/s/sse') || (url.includes('/s/ok') && typeof init?.body === 'string' && init.body.includes('"stream":true'))) {
        const sse = sseResponse([
          'data: {"id":"chatcmpl-p1b","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"}}]}\n\n',
          'data: {"id":"chatcmpl-p1b","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":2,"total_tokens":6}}\n\n',
          'data: [DONE]\n\n',
        ]);
        return new Response(sse.body, {
          status: 200,
          headers: {
            'content-type': 'text/event-stream',
            'x-ratelimit-remaining-requests': '99',
            'x-ratelimit-limit-requests': '100',
          },
        });
      }
      return installStagingDefaultResponse(url, init);
    });

    function installStagingDefaultResponse(url: string, init?: RequestInit): Response | Promise<Response> {
      if (url.includes('nonexistent-p1b-probe.invalid')) {
        return Promise.reject(new TypeError('DNS resolution failed for .invalid host'));
      }
      if (url.includes('/s/401')) return jsonResponse({ error: { message: 'Invalid API key' } }, 401);
      if (url.includes('/s/403-json')) return jsonResponse({ error: { message: 'Account permission denied' } }, 403);
      if (url.includes('/s/403-waf')) {
        return new Response('<html><title>Attention Required! | Cloudflare</title></html>', {
          status: 403,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      if (url.includes('/s/429')) {
        return jsonResponse({ error: { message: 'Rate limit exceeded' } }, 429, { 'retry-after': '45' });
      }
      if (url.includes('/s/503')) return jsonResponse({ error: { message: 'Upstream temporarily unavailable' } }, 503);
      if (url.includes('/s/timeout')) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted', 'AbortError')));
        });
      }
      if (url.includes('/s/ok')) {
        return jsonResponse(
          {
            id: 'chatcmpl-p1b-ok',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
          },
          200,
          { 'x-ratelimit-remaining-requests': '99', 'x-ratelimit-limit-requests': '100' },
        );
      }
      throw new Error(`Unexpected upstream URL: ${url}`);
    }

    const resC = await runJobCAdminTests(client, d1, {
      enableAnalyticsRefreshTest: true,
      kv: kvAdapter,
    });
    expect(resC.analyticsRefreshExecuted).toBe(true);
    expect(resC.passed).toContain('hosting_worker_subrequests_daily');

    const resD = await runJobDProviderTests(client, d1, {
      mockBaseUrl: 'https://mock.relaynest.test',
      kv: kvAdapter,
    });
    expect(resD.mockPassed).toContain('mock_sse_stream');

    // Exact baseline parity preserved across EVERY tracked table
    expect(tableCount(bundle, 'providers')).toBe(0);
    expect(tableCount(bundle, 'credentials')).toBe(0);
    expect(tableCount(bundle, 'fallback_groups')).toBe(0);
    expect(tableCount(bundle, 'models')).toBe(0);
    expect(tableCount(bundle, 'gateway_clients')).toBe(0);
    expect(tableCount(bundle, 'gateway_requests')).toBe(0);
    expect(tableCount(bundle, 'usage_events')).toBe(0);
    expect(tableCount(bundle, 'usage_daily')).toBe(0);
    expect(tableCount(bundle, 'quota_snapshots')).toBe(0);
    expect(tableCount(bundle, 'rotation_state')).toBe(0);
    expect(tableCount(bundle, 'audit_events')).toBe(2);
    expect(tableCount(bundle, 'alert_events')).toBe(1);
    expect(tableCount(bundle, 'hosting_metrics')).toBe(1);

    const adminWin = bundle.db.db
      .prepare(`SELECT count FROM rate_limit_windows WHERE scope = 'admin:global';`)
      .get() as { count: number } | undefined;
    expect(adminWin?.count).toBe(3);

    // Job-created models:public:v1 is removed; unrelated KV data remains
    expect(await bundle.kv.get('models:public:v1')).toBeNull();
    expect(await bundle.kv.get('unrelated:cache:v1')).toBe(JSON.stringify({ keep: true }));

    // Case B: CleanupTracker preserves pre-existing KV value & metadata intact even when worker mutations invalidate/alter KV
    const kvEvents = { puts: [] as Array<{ key: string; entry: unknown }>, deletes: [] as string[] };
    const spyingKv = createMemoryKvCleanupAdapter(bundle.kv, kvEvents);
    const baselineExpSec = Math.floor(Date.now() / 1000) + 1800;
    const origPayload = JSON.stringify({ object: 'list', data: [{ id: 'existing-model' }] });
    await bundle.kv.put('models:public:v1', origPayload, {
      metadata: { source: 'preexisting' },
      expiration: baselineExpSec,
    });
    const preserveTracker = new CleanupTracker(client, d1, { jobName: 'd', kv: spyingKv });
    preserveTracker.markStart();
    await preserveTracker.snapshotBaselineExternalState(['models:public:v1', 'unrelated:cache:v1']);
    preserveTracker.markKvMutatedInTest('models:public:v1', 'invalidated');
    // Simulate Worker invalidation during test
    await bundle.kv.delete('models:public:v1');
    await preserveTracker.cleanupAll();
    expect(kvEvents.deletes).toEqual([]);
    expect(kvEvents.puts.map((p) => p.key)).toEqual(['models:public:v1']);
    expect(await bundle.kv.get('models:public:v1')).toBe(origPayload);
    const snapAfterRestore = await spyingKv.getSnapshot('models:public:v1');
    expect(snapAfterRestore.metadata).toEqual({ source: 'preexisting' });
    expect(snapAfterRestore.expiration).toBe(baselineExpSec);
    expect(await bundle.kv.get('unrelated:cache:v1')).toBe(JSON.stringify({ keep: true }));
  });

  it('Finding 2: enforces fail-closed D1 parsing, parity checks across all 18 counts/routing/settings, and rejects fail-open Job F patterns', async () => {
    const fsMod = 'node:fs/promises';
    const fs = (await import(fsMod)) as { readFile(p: URL, enc: 'utf8'): Promise<string> };
    const wfPath = new URL('../../.github/workflows/phase1b-staging-verify.yml', import.meta.url);
    const workflowYaml = await fs.readFile(wfPath, 'utf8');
    const jobF = extractJobBlock(workflowYaml, 'job_f_post_run_lockdown');

    expect(() => auditJobFFailClosedParsingAndParity(jobF)).not.toThrow();

    const failOpenJobF = jobF.replace(
      'const settingsRows = parseBatchStrict(process.argv[1], "settings");',
      'const leaked = data?.[0]?.results || [];\n            const settingsRows = parseBatchStrict(process.argv[1], "settings");',
    );
    expect(() => auditJobFFailClosedParsingAndParity(failOpenJobF)).toThrow(/JOB_F_FAIL_OPEN_D1_PARSE_VIOLATION/);

    const missingTableParity = jobF.replace('"quota_snapshots",', '');
    expect(() => auditJobFFailClosedParsingAndParity(missingTableParity)).toThrow(/JOB_F_MISSING_PARITY_TABLE.*quota_snapshots/);

    // Extract actual inline scripts in Job F
    const incompleteMatch = jobF.match(/INCOMPLETE_JSON=\$\([\s\S]*?\n\s*node -e '([\s\S]*?)' "\$INCOMPLETE_JSON"/);
    expect(incompleteMatch?.[1]).toBeTruthy();
    const parityMatch = jobF.match(/RAW_ROUTING_JSON=\$\([\s\S]*?\n\s*node -e '([\s\S]*?)' "\$RAW_SETTINGS_JSON" "\$COUNTS_JSON" "\$RAW_ROUTING_JSON"/);
    expect(parityMatch?.[1]).toBeTruthy();

    class ExitSignal extends Error {
      constructor(public readonly code: number, public readonly stderr: string) {
        super(`EXIT_${code}: ${stderr}`);
      }
    }

    const runNode = (script: string, args: string[], envVars: Record<string, string> = {}) => {
      let stdout = '';
      let stderr = '';
      const mockProc = {
        argv: ['node', ...args],
        env: envVars,
        stdout: { write: (s: unknown) => { stdout += String(s); return true; } },
        exit: (code = 0): never => { throw new ExitSignal(code, stderr); },
      };
      const mockCons = {
        log: (...a: unknown[]) => { stdout += `${a.map(String).join(' ')}\n`; },
        error: (...a: unknown[]) => { stderr += `${a.map(String).join(' ')}\n`; },
      };
      new Function('process', 'console', script)(mockProc, mockCons);
      return stdout;
    };

    const baseCounts = Object.fromEntries(EXPECTED_BASELINE_COUNT_FIELDS.map((k) => [k, k === 'settings' ? 2 : 0]));
    const baseSettings = [
      { key: 'admin.default_rate_limit_per_min', value_json: '60' },
      { key: 'plan.d1', value_json: '{"rows_written_per_day":100000}' },
    ];
    const baseRouting = [
      {
        id: 'default',
        selection_strategy: 'priority',
        free_only: 1,
        auto_routing_enabled: 1,
        max_total_attempts: 5,
        max_per_provider_attempts: 2,
        request_timeout_ms: 30000,
        cooldown_seconds: 60,
        circuit_failure_threshold: 3,
        circuit_window_seconds: 60,
        circuit_cooldown_seconds: 60,
        retry_policy_json: '{"retry_on":[429,503]}',
        is_active: 1,
      },
    ];
    const validSettingsResp = JSON.stringify([{ success: true, results: baseSettings }]);
    const validCountsResp = JSON.stringify([{ success: true, results: [baseCounts] }]);
    const validRoutingResp = JSON.stringify([{ success: true, results: baseRouting }]);

    const baseEnv = {
      BASELINE_COUNTS_JSON: JSON.stringify(baseCounts),
      BASELINE_SETTINGS_JSON: JSON.stringify(baseSettings),
      BASELINE_ROUTING_JSON: JSON.stringify(baseRouting),
    };

    expect(runNode(parityMatch![1]!, [validSettingsResp, validCountsResp, validRoutingResp], baseEnv)).toContain(
      'POST-RUN CLEANLINESS, ROUTING & SETTINGS PARITY PASSED.',
    );

    // Every malformed / unsuccessful / drifted shape MUST fail with explicit PARITY_FAILED
    for (const [args, label] of [
      [[validSettingsResp, 'not-json', validRoutingResp], 'table_counts'],
      [[validSettingsResp, JSON.stringify([{ success: false, results: [baseCounts] }]), validRoutingResp], 'table_counts'],
      [[validSettingsResp, JSON.stringify([{ success: true, results: null }]), validRoutingResp], 'table_counts'],
      [[JSON.stringify([{ success: true }]), validCountsResp, validRoutingResp], 'settings'],
      [[validSettingsResp, validCountsResp, JSON.stringify([{ success: true, results: [] }])], 'routing_policies'],
      [[validSettingsResp, validCountsResp, JSON.stringify([{ success: true, results: [{ ...baseRouting[0], free_only: 0 }] }])], 'routing_policies'],
      [[validSettingsResp, JSON.stringify([{ success: true, results: [{ ...baseCounts, hosting_metrics: 1 }] }]), validRoutingResp], 'counts\\[hosting_metrics\\]'],
      [[validSettingsResp, JSON.stringify([{ success: true, results: [{ ...baseCounts, alert_events: 1 }] }]), validRoutingResp], 'counts\\[alert_events\\]'],
      [[validSettingsResp, JSON.stringify([{ success: true, results: [{ ...baseCounts, quota_snapshots: 2 }] }]), validRoutingResp], 'counts\\[quota_snapshots\\]'],
    ] as const) {
      expect(() => runNode(parityMatch![1]!, [...args], baseEnv)).toThrow(new RegExp(`EXIT_1:.*PARITY_FAILED \\(${label}\\)`));
    }

    expect(() => runNode(incompleteMatch![1]!, [JSON.stringify([{ success: false, results: [] }])], baseEnv)).toThrow(
      /EXIT_1:.*PARITY_FAILED \(incomplete_runs\)/,
    );

    expect(() =>
      verifyJobFParityResponses({
        incompleteRunsResponse: JSON.stringify([{ success: true, results: [] }]),
        countsResponse: JSON.stringify([{ success: true, results: [baseCounts] }]),
        settingsResponse: validSettingsResp,
        routingResponse: validRoutingResp,
        baselineCounts: parseJobATableCountsResponse(validCountsResp),
        baselineSettings: baseSettings,
        baselineRouting: parseJobARoutingPoliciesResponse(validRoutingResp),
      }),
    ).not.toThrow();
  });

  it('Finding 3: justifies Job E synthetic cap=300 (hardStop=298, maxPreexisting=80) and aborts cleanly at 81 or unexpected pre-E3 write growth', async () => {
    expect(JOB_E_TEST_DAILY_WRITE_CAP).toBe(300);
    expect(JOB_E_HARD_STOP_CAP).toBe(298);
    expect(JOB_E_MAX_PEAK_RESERVE_PATH).toBe(209);
    expect(JOB_E_MAX_PREEXISTING_EFFECTIVE_WRITES).toBe(80);

    const plan80 = evaluateJobEPrecheckBudget({
      existingObservedWrites: 80,
      existingEstimatedWrites: 80,
      existingReservedWrites: 0,
    });
    expect(plan80.hardStopCap).toBe(298);
    expect(plan80.maxPreexistingAllowed).toBe(80);
    expect(plan80.remainingMargin).toBeGreaterThanOrEqual(9);

    expect(() =>
      evaluateJobEPrecheckBudget({
        existingObservedWrites: 81,
        existingEstimatedWrites: 81,
        existingReservedWrites: 0,
      }),
    ).toThrow(/ABORT_BUDGET_PRECHECK_EXCEEDED.*81.*80.*300/);

    expect(() =>
      evaluateJobEPrecheckBudget({
        dailyCap: 100,
        existingObservedWrites: 0,
        existingEstimatedWrites: 0,
        existingReservedWrites: 0,
      }),
    ).toThrow(/INVALID_JOB_E_BUDGET_CAP/);

    // Full end-to-end execution at exact max threshold (80) clears E1-E5 and restores alert_events/budget cleanly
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
      UPDATE settings SET value_json = '500' WHERE key = 'admin.default_rate_limit_per_min';
      INSERT INTO d1_write_budget_daily (utc_date, reserved_writes, observed_writes, estimated_writes, highest_stage_alert, updated_at)
      VALUES ('${todayUtc}', 0, 80, 80, 0, 1000);
    `);
    installStagingMockResponses(mockFetch);

    const res = await runJobED1BudgetTests(client, d1, {
      mockBaseUrl: 'https://mock.relaynest.test',
      isolatedStagingConfirmed: true,
      kv: createMemoryKvCleanupAdapter(bundle.kv),
    });
    expect(res.passed).toHaveLength(5);
    expect(tableCount(bundle, 'alert_events')).toBe(0);
    expect(tableCount(bundle, 'audit_events')).toBe(0);
    const restoredToday = bundle.db.db
      .prepare(`SELECT observed_writes, reserved_writes FROM d1_write_budget_daily WHERE utc_date = '${todayUtc}';`)
      .get() as { observed_writes: number; reserved_writes: number };
    expect(restoredToday).toEqual({ observed_writes: 80, reserved_writes: 0 });

    // Unexpected pre-E3 write growth aborts fail-closed BEFORE E3 streaming reserve AND still cleans up E1-E2 resources
    let seenBudgetPolls = 0;
    const growthD1: D1Executor = {
      ...d1,
      async query<T extends Record<string, unknown>>(sql: string): Promise<T[]> {
        if (sql.includes('SELECT observed_writes, estimated_writes, reserved_writes')) {
          seenBudgetPolls += 1;
          if (seenBudgetPolls === 2) {
            return [{ observed_writes: 250, estimated_writes: 250, reserved_writes: 0 }] as unknown as T[];
          }
        }
        return d1.query<T>(sql);
      },
    };
    await expect(
      runJobED1BudgetTests(client, growthD1, {
        mockBaseUrl: 'https://mock.relaynest.test',
        isolatedStagingConfirmed: true,
        kv: createMemoryKvCleanupAdapter(bundle.kv),
      }),
    ).rejects.toThrow(/ABORT_UNEXPECTED_WRITE_GROWTH/);
    expect(seenBudgetPolls).toBe(2);
    expect(tableCount(bundle, 'providers')).toBe(0);
    expect(tableCount(bundle, 'audit_events')).toBe(0);
    expect(tableCount(bundle, 'd1_write_reservations')).toBe(0);
  });

  it('Finding 4: PacedAdminClient serializes concurrent calls, respects Retry-After/backoff, retries transient failures, redacts logs, and fails explicitly on exhaustion', async () => {
    const delays: number[] = [];
    const logs: string[] = [];
    let currentTime = 1_000_000;
    const fakeSleep = async (ms: number) => {
      delays.push(ms);
      currentTime += ms;
    };

    expect(parseRetryAfterMs('3')).toBe(3000);
    expect(parseRetryAfterMs(new Date(currentTime + 4500).toUTCString(), currentTime)).toBeGreaterThanOrEqual(4000);
    expect(parseRetryAfterMs('invalid')).toBe(0);

    // Test 1: 429 w/ Retry-After succeeds after 2 retries + concurrent calls remain >= minIntervalMs apart
    let seq = 0;
    const callTimestamps: number[] = [];
    const transport: HttpTransport = {
      async request(url: string) {
        seq += 1;
        callTimestamps.push(currentTime);
        currentTime += 50;
        if (url.includes('/flaky') && seq <= 2) {
          return {
            status: 429,
            headers: new Headers({ 'retry-after': seq === 1 ? '4' : '1' }),
            text: JSON.stringify({ error: { message: `Slow down secret=${TEST_ADMIN_TOKEN}` } }),
            json: { error: { message: 'Slow down' } },
          };
        }
        return {
          status: 200,
          headers: new Headers(),
          text: JSON.stringify({ data: { ok: true } }),
          json: { data: { ok: true } },
        };
      },
    };

    const paced = new PacedAdminClient({
      baseUrl: 'https://relaynest-staging.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      transport,
      minIntervalMs: 2600,
      maxRetries: 3,
      baseBackoffMs: 1500,
      maxRetryDelayMs: 65_000,
      sleepFn: fakeSleep,
      randomFn: () => 0.5,
      logFn: (m) => logs.push(m),
    });

    const [r1, r2] = await Promise.all([
      paced.admin('GET', '/admin/v1/flaky'),
      paced.admin('GET', '/admin/v1/ok'),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(delays[0]).toBeGreaterThanOrEqual(4000); // Retry-After: 4 respected
    expect(delays.some((d) => d >= 2600)).toBe(true); // Inter-request minIntervalMs enforced across concurrent callers
    expect(logs.join('\n')).not.toContain(TEST_ADMIN_TOKEN);

    // Test 2: Repeated 429 exhaustion throws ADMIN_RATE_LIMIT_EXHAUSTED cleanly
    const always429 = new PacedAdminClient({
      baseUrl: 'https://relaynest-staging.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      transport: {
        async request() {
          return {
            status: 429,
            headers: new Headers({ 'retry-after': '1' }),
            text: '{"error":"rate"}',
            json: { error: 'rate' },
          };
        },
      },
      minIntervalMs: 10,
      maxRetries: 2,
      baseBackoffMs: 20,
      sleepFn: fakeSleep,
      randomFn: () => 0,
      logFn: (m) => logs.push(m),
    });
    await expect(always429.admin('GET', '/admin/v1/providers')).rejects.toThrow(/ADMIN_RATE_LIMIT_EXHAUSTED/);

    // Test 3: Non-idempotent POST aborts immediately (1 attempt, zero retries) on timeout while GET retries and fails after maxRetries
    let postTimeoutCalls = 0;
    const alwaysTimeoutPost = new PacedAdminClient({
      baseUrl: 'https://relaynest-staging.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      transport: {
        async request() {
          postTimeoutCalls += 1;
          throw new DOMException(`Timeout Bearer ${TEST_ADMIN_TOKEN}`, 'TimeoutError');
        },
      },
      minIntervalMs: 10,
      maxRetries: 3,
      baseBackoffMs: 10,
      sleepFn: fakeSleep,
      logFn: (m) => logs.push(m),
    });
    await expect(alwaysTimeoutPost.admin('POST', '/admin/v1/providers')).rejects.toThrow(
      /ADMIN_REQUEST_FAILED.*non-idempotent/,
    );
    expect(postTimeoutCalls).toBe(1);
    expect(logs.join('\n')).not.toContain(TEST_ADMIN_TOKEN);

    let getTimeoutCalls = 0;
    const alwaysTimeoutGet = new PacedAdminClient({
      baseUrl: 'https://relaynest-staging.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      transport: {
        async request() {
          getTimeoutCalls += 1;
          throw new DOMException(`Timeout Bearer ${TEST_ADMIN_TOKEN}`, 'TimeoutError');
        },
      },
      minIntervalMs: 10,
      maxRetries: 2,
      baseBackoffMs: 10,
      sleepFn: fakeSleep,
      logFn: (m) => logs.push(m),
    });
    await expect(alwaysTimeoutGet.admin('GET', '/admin/v1/settings')).rejects.toThrow(/ADMIN_REQUEST_FAILED/);
    expect(getTimeoutCalls).toBe(3);
  });

  it('Finding 5b: waitForBackgroundWritesSettled polls until background waitUntil completes and fails clearly on timeout', async () => {
    const bundle = await createTestEnv({ ENVIRONMENT: 'staging' });
    const d1 = createSqliteD1Executor(bundle);
    let polls = 0;
    const delayedD1: D1Executor = {
      ...d1,
      async query<T extends Record<string, unknown>>(sql: string): Promise<T[]> {
        if (sql.includes('FROM gateway_requests')) {
          polls += 1;
          if (polls === 3) {
            bundle.db.db.exec(`
              INSERT INTO gateway_clients (id, label, key_prefix, key_last4, key_hash, enabled, created_at)
              VALUES ('c_poll', 'Poll', 'rn_pl', '1234', 'h_poll', 1, 1000);
              INSERT INTO providers (id, name, base_url, adapter_type, auth_type, priority, enabled, created_at, updated_at)
              VALUES ('p_poll', 'PollProv', 'https://mock.relaynest.test/ok', 'openai_compatible', 'bearer', 1, 1, 1000, 1000);
              INSERT INTO gateway_requests (id, client_id, model_requested, model_resolved, status, http_status, attempts, error_code, duration_ms, created_at)
              VALUES ('req_poll_3', 'c_poll', 'm', 'm', 'success', 200, 1, NULL, 10, 1000);
              INSERT INTO usage_events (id, request_id, attempt_no, client_id, provider_id, model_group_public_id, model_upstream_id, status, created_at)
              VALUES ('ue_poll_3', 'req_poll_3', 1, 'c_poll', 'p_poll', 'm', 'upstream-m', 'success', 1000);
            `);
          }
        }
        return d1.query<T>(sql);
      },
    };

    const settled = await waitForBackgroundWritesSettled(delayedD1, {
      requestId: 'req_poll_3',
      expectUsageEvent: true,
      maxWaitMs: 5000,
      pollIntervalMs: 20,
      sleepFn: async () => {},
    });
    expect(settled).toEqual({
      gatewayRequestFound: true,
      usageEventsCount: 1,
      reservationReconciled: true,
    });
    expect(polls).toBe(3);

    await expect(
      waitForBackgroundWritesSettled(d1, {
        requestId: 'req_never_arrives',
        expectUsageEvent: true,
        maxWaitMs: 120,
        pollIntervalMs: 30,
      }),
    ).rejects.toThrow(/BACKGROUND_WRITE_TIMEOUT/);
  });

  it('Finding 6: Job G validates git diff --raw --no-renames strictly against renames, copies, deletions, mode flips, empty diffs, and malformed output', async () => {
    const fsMod = 'node:fs/promises';
    const fs = (await import(fsMod)) as { readFile(p: URL, enc: 'utf8'): Promise<string> };
    const wfPath = new URL('../../.github/workflows/phase1b-staging-verify.yml', import.meta.url);
    const workflowYaml = await fs.readFile(wfPath, 'utf8');
    const jobG = extractJobBlock(workflowYaml, 'job_g_recovery_cleanup');

    expect(() => auditJobRawDiffGuard(jobG, 'job_g_recovery_cleanup')).not.toThrow();
    expect(() =>
      auditJobRawDiffGuard(jobG.replace('diff --raw --no-renames', 'diff --name-status'), 'job_g_recovery_cleanup'),
    ).toThrow(/JOB_MISSING_RAW_DIFF_GUARD/);

    const goodRaw = [
      ':000000 100644 0000000000000000000000000000000000000000 1111111111111111111111111111111111111111 A\t.github/workflows/phase1b-staging-verify.yml',
      ':100644 100644 2222222222222222222222222222222222222222 3333333333333333333333333333333333333333 M\tbackend/scripts/phase1b-staging/common.ts',
    ].join('\n');
    expect(() => validateHarnessDiffEntries(parseGitDiffRawOutput(goodRaw))).not.toThrow();

    for (const [badDiff, errRegex] of [
      ['', /EMPTY_HARNESS_DIFF/],
      ['M\tREADME.md', /MALFORMED_GIT_DIFF_RAW/],
      [':100644 100644 aaa bbb M\tREADME.md\textra', /MALFORMED_GIT_DIFF_RAW/],
      [':100644 100644 aaaaaaa bbbbbbb M\tREADME.md', /DISALLOWED_HARNESS_PATH/],
      [':000000 100644 0000000 bbbbbbb A\tnotes/hack.md', /DISALLOWED_HARNESS_PATH/],
      [':100644 100644 aaaaaaa bbbbbbb M\tbackend/src/index.ts', /FROZEN_SOURCE_VIOLATION/],
      [':100644 100755 aaaaaaa bbbbbbb M\tbackend/scripts/phase1b-staging/cli.ts', /DISALLOWED_FILE_MODE/],
      [':000000 120000 0000000 bbbbbbb A\tbackend/scripts/phase1b-staging/link.ts', /DISALLOWED_FILE_MODE/],
      [':100644 000000 aaaaaaa 0000000 D\tbackend/tests/phase1b-staging-harness.test.ts', /DISALLOWED_GIT_CHANGE_STATUS/],
      [':100644 100644 aaaaaaa bbbbbbb R100\tbackend/scripts/phase1b-staging/old.ts\tbackend/scripts/phase1b-staging/new.ts', /DISALLOWED_GIT_CHANGE_STATUS/],
      [':100644 100644 aaaaaaa bbbbbbb C100\tbackend/scripts/phase1b-staging/old.ts\tbackend/scripts/phase1b-staging/new.ts', /DISALLOWED_GIT_CHANGE_STATUS/],
    ] as const) {
      expect(() => validateHarnessDiffEntries(parseGitDiffRawOutput(badDiff))).toThrow(errRegex);
    }
  });

  it('Finding 7: recovers baseline-only and full mid-run crashes safely without secrets, handles repeated invocation safely, and preserves unrelated rows', async () => {
    const bundle = await createTestEnv({ ENVIRONMENT: 'staging' });
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    const d1 = createSqliteD1Executor(bundle);
    const kvAdapter = createMemoryKvCleanupAdapter(bundle.kv);
    const client = new PacedAdminClient({
      baseUrl: 'https://relaynest-staging.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      transport: createAppTransport(app, bundle),
      minIntervalMs: 0,
    });

    const now = Date.now();
    const minWin = Math.floor(now / 60_000) * 60_000;
    bundle.db.db.exec(`
      INSERT INTO gateway_clients (id, label, key_prefix, key_last4, key_hash, enabled, created_at)
      VALUES ('key_p1b_keep_me', 'KeepMe', 'rn_kp', 'keep', 'hash_keep_1', 1, 1000);
      INSERT INTO rate_limit_windows (scope, window_start, expires_at, count, updated_at)
      VALUES ('admin:global', ${minWin}, ${minWin + 120_000}, 4, ${now});
    `);

    // Case 1: Crash right after baseline journal flush BEFORE any entity creation
    const earlyTracker = new CleanupTracker(client, d1, { runId: 'p1b_crash_early', jobName: 'c', kv: kvAdapter });
    earlyTracker.markStart();
    await earlyTracker.snapshotBaselineExternalState(['models:public:v1']);
    await earlyTracker.flushJournal('staging.verify.in_progress');
    // Simulate partial rate limit & settings mutations prior to SIGKILL
    earlyTracker.trackSettingsSnapshot({ 'security.provider_host_allowlist': [] });
    earlyTracker.markSettingsMutated();
    await earlyTracker.flushJournal('staging.verify.in_progress');
    bundle.db.db.exec(`UPDATE rate_limit_windows SET count = 9 WHERE scope = 'admin:global' AND window_start = ${minWin};`);

    await recoverIncompleteRun(client, d1, {
      targetRunId: 'p1b_crash_early',
      ownerAuthorized: true,
      preserveEvidence: () => {},
      kv: kvAdapter,
    });
    const winAfterEarly = bundle.db.db
      .prepare(`SELECT count FROM rate_limit_windows WHERE scope = 'admin:global' AND window_start = ${minWin};`)
      .get() as { count: number };
    expect(winAfterEarly.count).toBe(4);
    expect(await detectIncompleteRuns(d1)).toEqual([]);

    // Case 2: Mid-run crash with secret credential, alert_events, hosting_metrics, audit_events, and KV
    const midTracker = new CleanupTracker(client, d1, { runId: 'p1b_crash_mid', jobName: 'd', kv: kvAdapter });
    midTracker.markStart();
    await midTracker.snapshotBaselineExternalState(['models:public:v1']);
    const routingRes = await client.admin('GET', '/admin/v1/routing');
    midTracker.trackRoutingSnapshot((routingRes.json?.data as Record<string, unknown>) as never);
    midTracker.markRoutingMutated();
    const provRes = await client.admin('POST', '/admin/v1/providers', {
      name: 'CrashMidProv',
      base_url: 'https://mock.relaynest.test/s/ok',
      adapter_type: 'openai_compatible',
      auth_type: 'bearer',
    });
    const provId = String((provRes.json?.data as Record<string, unknown>).id);
    midTracker.providerIds.add(provId);
    const credRes = await client.admin('POST', `/admin/v1/providers/${provId}/credentials`, {
      label: 'CrashCred',
      secret: 'sk-super-secret-do-not-expose-in-evidence',
    });
    const credId = String((credRes.json?.data as Record<string, unknown>).id);
    midTracker.credentialIds.add(credId);
    midTracker.markKvMutatedInTest('models:public:v1', 'write_in_flight');
    await bundle.kv.put('models:public:v1', JSON.stringify([{ id: 'temp-model' }]));
    await midTracker.recordPostMutationKvSnapshot('models:public:v1');
    midTracker.hostingMetricIds.add('hm_crash_mid');

    bundle.db.db.exec(`
      INSERT INTO alert_events (id, type, severity, title, detail, resource_type, resource_id, dedupe_key, created_at)
      VALUES ('alt_crash_mid', 'hosting_threshold', 'warning', 'Budget 75%', '75%', 'd1', 'relaynest-db', 'crash_mid_75', ${Date.now()});
      INSERT INTO hosting_metrics (id, metric_name, metric_value, unit, status, source, coverage, observed_at)
      VALUES
        ('hm_crash_mid', 'worker_requests_daily', 42, 'count', 'cloudflare_reported', 'cf', 'day', ${Date.now()}),
        ('hm_concurrent_external_keep', 'worker_requests_daily', 99, 'count', 'cloudflare_reported', 'external', 'day', ${Date.now()});
      INSERT INTO audit_events (id, actor, action, resource_type, resource_id, safe_metadata_json, created_at)
      VALUES
        ('aud_crash_set', 'admin', 'settings.update', 'settings', NULL, '{}', ${Date.now()}),
        ('aud_crash_rot', 'admin', 'routing.update', 'routing_policy', 'default', '{}', ${Date.now()});
    `);
    await midTracker.flushJournal('staging.verify.in_progress');

    let capturedMidEvidence: RecoveryEvidenceBundle | null = null;
    await recoverIncompleteRun(client, d1, {
      targetRunId: 'p1b_crash_mid',
      ownerAuthorized: true,
      preserveEvidence: (ev) => {
        capturedMidEvidence = ev;
        expect(ev.liveRows.credentials.some((c) => c.id === credId)).toBe(true);
        expect(JSON.stringify(ev)).not.toContain('encrypted_secret');
        expect(JSON.stringify(ev)).not.toContain('sk-super-secret-do-not-expose-in-evidence');
      },
      kv: kvAdapter,
    });
    expect(capturedMidEvidence).not.toBeNull();
    expect(tableCount(bundle, 'providers')).toBe(0);
    expect(tableCount(bundle, 'credentials')).toBe(0);
    expect(tableCount(bundle, 'alert_events')).toBe(0);
    // Owned hm_crash_mid deleted while concurrent external metric hm_concurrent_external_keep survived
    expect(tableCount(bundle, 'hosting_metrics')).toBe(1);
    const keptMetric = bundle.db.db.prepare(`SELECT id FROM hosting_metrics;`).get() as { id: string };
    expect(keptMetric.id).toBe('hm_concurrent_external_keep');
    expect(await bundle.kv.get('models:public:v1')).toBeNull();
    expect(tableCount(bundle, 'gateway_clients')).toBe(1); // key_p1b_keep_me preserved

    // Re-running recovery on already-recovered journal fails cleanly (idempotent safety)
    await expect(
      recoverIncompleteRun(client, d1, {
        targetRunId: 'p1b_crash_mid',
        ownerAuthorized: true,
        preserveEvidence: () => {},
      }),
    ).rejects.toThrow(/INCOMPLETE_RUN_NOT_FOUND/);
  });

  it('Finding 8: D1 batch execution strictly enforces JSON parsing, batch success flags, and rejects partial multi-batch failures', async () => {
    expect(parseD1JsonBatches(JSON.stringify([{ success: true, results: [{ x: 1 }] }]), { requireSingleBatch: true })).toHaveLength(1);
    expect(
      parseD1JsonBatches(
        JSON.stringify([
          { success: true, results: [] },
          { success: true, results: [] },
        ]),
        { requireSingleBatch: false },
      ),
    ).toHaveLength(2);

    expect(() => parseD1JsonBatches('', { context: 'test' })).toThrow(/EMPTY_D1_RESPONSE/);
    expect(() => parseD1JsonBatches('{invalid', { context: 'test' })).toThrow(/MALFORMED_D1_JSON/);
    expect(() => parseD1JsonBatches('[]', { context: 'test' })).toThrow(/UNCERTAIN_D1_RESPONSE/);
    expect(() => parseD1JsonBatches(JSON.stringify([{ success: false, error: 'syntax error', results: [] }]))).toThrow(
      /D1_BATCH_FAILED.*syntax error/,
    );
    expect(() =>
      parseD1JsonBatches(
        JSON.stringify([
          { success: true, results: [] },
          { success: false, error: 'constraint failed' },
        ]),
        { requireSingleBatch: false },
      ),
    ).toThrow(/D1_BATCH_FAILED.*index 1.*constraint failed/);
    expect(() => parseD1JsonBatches(JSON.stringify([{ success: true, results: null }]))).toThrow(/UNCERTAIN_D1_RESPONSE/);
    expect(() => parseD1JsonBatches(JSON.stringify([null]))).toThrow(/MALFORMED_D1_BATCH/);

    const strictExec = createStrictD1ExecutorFromRunner({
      databaseName: EXPECTED_STAGING_D1_NAME,
      verifyDatabaseIdentity: async () => {},
      runSql: async (sql) => {
        if (sql.includes('FAIL_PARTIAL')) {
          return JSON.stringify([
            { success: true, results: [] },
            { success: false, error: 'second statement failed' },
          ]);
        }
        return JSON.stringify([{ success: true, results: [] }, { success: true, results: [] }]);
      },
    });
    await expect(strictExec.execute('FAIL_PARTIAL;')).rejects.toThrow(/D1_BATCH_FAILED.*index 1/);
    await expect(strictExec.query('SELECT 1;')).rejects.toThrow(/UNCERTAIN_D1_RESPONSE/);
  });

  it('Pass 2 — Finding 1: createCloudflareKvAdapter captures values/metadata/expiration, restores via multipart PUT, and fails closed on read/meta/restore/delete errors', async () => {
    const validExp = Math.floor(Date.now() / 1000) + 1800;
    const putCalls: Array<{ url: string; body: string; contentType: string }> = [];

    const adapter = createCloudflareKvAdapter({
      accountId: 'cf-acc-1',
      kvNamespaceId: 'cf-kv-1',
      apiToken: 'cf-tok-secret',
      transport: {
        async request(url, init) {
          const headers = new Headers(init.headers);
          if (url.endsWith('/values/models%3Apublic%3Av1') && init.method === 'GET') {
            return { status: 200, headers: new Headers(), text: '[{"id":"orig"}]', json: null };
          }
          if (url.includes('/keys?prefix=models%3Apublic%3Av1') && init.method === 'GET') {
            return {
              status: 200,
              headers: new Headers(),
              text: '{}',
              json: {
                success: true,
                result: [
                  {
                    name: 'models:public:v1',
                    expiration: validExp,
                    metadata: { v: 2, owner: 'cache' },
                  },
                ],
                result_info: {},
              },
            };
          }
          if (url.endsWith('/values/absent%3Akey') && init.method === 'GET') {
            return { status: 404, headers: new Headers(), text: '', json: null };
          }
          if (url.endsWith('/values/meta%3Afail') && init.method === 'GET') {
            return { status: 200, headers: new Headers(), text: 'v', json: null };
          }
          if (url.includes('/keys?prefix=meta%3Afail') && init.method === 'GET') {
            return { status: 500, headers: new Headers(), text: 'err', json: { success: false } };
          }
          if (url.includes('/values/models%3Apublic%3Av1') && init.method === 'PUT') {
            putCalls.push({
              url,
              body: String(init.body ?? ''),
              contentType: headers.get('content-type') ?? '',
            });
            return { status: 200, headers: new Headers(), text: '{"success":true}', json: { success: true } };
          }
          if (url.includes('/values/restore%3Afail') && init.method === 'PUT') {
            return { status: 500, headers: new Headers(), text: 'err', json: null };
          }
          if (url.endsWith('/values/models%3Apublic%3Av1') && init.method === 'DELETE') {
            return { status: 200, headers: new Headers(), text: '{"success":true}', json: { success: true } };
          }
          if (url.endsWith('/values/absent%3Akey') && init.method === 'DELETE') {
            return { status: 404, headers: new Headers(), text: '', json: null };
          }
          if (url.endsWith('/values/readonly%3Akey') && init.method === 'DELETE') {
            return { status: 403, headers: new Headers(), text: '', json: null };
          }
          return { status: 500, headers: new Headers(), text: 'server err', json: null };
        },
      },
    });

    const snap = await adapter.getSnapshot('models:public:v1');
    expect(snap.exists).toBe(true);
    expect(snap.value).toBe('[{"id":"orig"}]');
    expect(snap.valueSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(snap.metadata).toEqual({ v: 2, owner: 'cache' });
    expect(snap.expiration).toBe(validExp);

    expect((await adapter.getSnapshot('absent:key')).exists).toBe(false);
    await expect(adapter.getSnapshot('boom:key')).rejects.toThrow(/KV_READ_FAILED/);
    await expect(adapter.getSnapshot('meta:fail')).rejects.toThrow(/KV_METADATA_READ_FAILED/);

    await adapter.putSnapshot('models:public:v1', {
      value: '[{"id":"orig"}]',
      metadata: { v: 2, owner: 'cache' },
      expiration: validExp,
    });
    expect(putCalls).toHaveLength(1);
    expect(putCalls[0]!.url).toContain(`?expiration=${validExp}`);
    expect(putCalls[0]!.contentType).toContain('multipart/form-data; boundary=');
    expect(putCalls[0]!.body).toContain('[{"id":"orig"}]');
    expect(putCalls[0]!.body).toContain('{"v":2,"owner":"cache"}');

    await expect(
      adapter.putSnapshot('models:public:v1', { value: 'x', expiration: Math.floor(Date.now() / 1000) + 10 }),
    ).rejects.toThrow(/KV_RESTORE_FAILED.*60s/);
    await expect(adapter.putSnapshot('restore:fail', { value: 'x' })).rejects.toThrow(/KV_RESTORE_FAILED/);

    expect(await adapter.delete('models:public:v1')).toBe('deleted');
    expect(await adapter.delete('absent:key')).toBe('absent');
    await expect(adapter.delete('readonly:key')).rejects.toThrow(/KV_DELETE_FAILED.*403/);
    await expect(adapter.delete('boom:key')).rejects.toThrow(/KV_DELETE_FAILED.*500/);
  });

  it('Pass 2 — Finding 1b: preserves & restores pre-existing KV values across mutations, fails closed on restore errors and concurrent KV modifications, and restores across crash recovery', async () => {
    const bundle = await createTestEnv({ ENVIRONMENT: 'staging' });
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    const d1 = createSqliteD1Executor(bundle);
    const kvAdapter = createMemoryKvCleanupAdapter(bundle.kv);
    const client = new PacedAdminClient({
      baseUrl: 'https://relaynest-staging.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      transport: createAppTransport(app, bundle),
      minIntervalMs: 0,
    });

    const expFuture = Math.floor(Date.now() / 1000) + 2400;
    const preVal = JSON.stringify({ object: 'list', data: [{ id: 'prod-model-v1', object: 'model' }] });
    await bundle.kv.put('models:public:v1', preVal, {
      metadata: { origin: 'pre-existing', rev: 7 },
      expiration: expFuture,
    });
    bundle.db.db.exec(`UPDATE settings SET value_json = '500' WHERE key = 'admin.default_rate_limit_per_min';`);
    installStagingMockResponses(mockFetch);

    // 1. Pre-existing KV value modified/invalidated by Job C + Job D is restored identically
    await runJobCAdminTests(client, d1, { enableAnalyticsRefreshTest: false, kv: kvAdapter });
    expect(await bundle.kv.get('models:public:v1')).toBe(preVal);
    expect((await kvAdapter.getSnapshot('models:public:v1')).metadata).toEqual({ origin: 'pre-existing', rev: 7 });

    await runJobDProviderTests(client, d1, { mockBaseUrl: 'https://mock.relaynest.test', kv: kvAdapter });
    expect(await bundle.kv.get('models:public:v1')).toBe(preVal);
    expect((await kvAdapter.getSnapshot('models:public:v1')).metadata).toEqual({ origin: 'pre-existing', rev: 7 });

    // 2. Concurrent external modification on pre-existing key refuses overwrite fail-closed
    const concTrackerPre = new CleanupTracker(client, d1, { jobName: 'c', kv: kvAdapter });
    concTrackerPre.markStart();
    await concTrackerPre.snapshotBaselineExternalState(['models:public:v1']);
    concTrackerPre.markKvMutatedInTest('models:public:v1', 'invalidated');
    await bundle.kv.put('models:public:v1', JSON.stringify({ external: 'concurrent-writer' }));
    await expect(concTrackerPre.cleanupAll()).rejects.toThrow(/CONCURRENT_KV_MODIFICATION_DETECTED/);
    expect(await bundle.kv.get('models:public:v1')).toBe(JSON.stringify({ external: 'concurrent-writer' }));

    // 3. Concurrent external creation on previously absent key refuses delete fail-closed
    await bundle.kv.delete('models:public:v1');
    const concTrackerAbs = new CleanupTracker(client, d1, { jobName: 'c', kv: kvAdapter });
    concTrackerAbs.markStart();
    await concTrackerAbs.snapshotBaselineExternalState(['models:public:v1']);
    concTrackerAbs.trackKvKey('models:public:v1');
    await bundle.kv.put('models:public:v1', JSON.stringify({ external: 'created-during-run' }));
    await expect(concTrackerAbs.cleanupAll()).rejects.toThrow(/CONCURRENT_KV_MODIFICATION_DETECTED/);
    expect(await bundle.kv.get('models:public:v1')).toBe(JSON.stringify({ external: 'created-during-run' }));

    // 4. Restoration failure fails closed
    await bundle.kv.put('models:public:v1', preVal, { metadata: { rev: 9 }, expiration: expFuture });
    const failingRestoreKv: KvCleanupAdapter = {
      ...kvAdapter,
      async putSnapshot() {
        throw new Error('KV_RESTORE_FAILED: simulated write error');
      },
    };
    const failRestoreTracker = new CleanupTracker(client, d1, { jobName: 'd', kv: failingRestoreKv });
    failRestoreTracker.markStart();
    await failRestoreTracker.snapshotBaselineExternalState(['models:public:v1']);
    failRestoreTracker.markKvMutatedInTest('models:public:v1', 'invalidated');
    await bundle.kv.delete('models:public:v1');
    await expect(failRestoreTracker.cleanupAll()).rejects.toThrow(/KV_RESTORE_FAILED/);

    // 5. Interrupted run recovery restores pre-existing KV value & metadata identically
    await bundle.kv.put('models:public:v1', preVal, { metadata: { rev: 11 }, expiration: expFuture });
    const crashKvTracker = new CleanupTracker(client, d1, { runId: 'p1b_kv_crash', jobName: 'd', kv: kvAdapter });
    crashKvTracker.markStart();
    await crashKvTracker.snapshotBaselineExternalState(['models:public:v1']);
    crashKvTracker.markKvMutatedInTest('models:public:v1', 'invalidated');
    await crashKvTracker.flushJournal('staging.verify.in_progress');
    await bundle.kv.delete('models:public:v1');

    await recoverIncompleteRun(client, d1, {
      targetRunId: 'p1b_kv_crash',
      ownerAuthorized: true,
      preserveEvidence: () => {},
      kv: kvAdapter,
    });
    expect(await bundle.kv.get('models:public:v1')).toBe(preVal);
    expect((await kvAdapter.getSnapshot('models:public:v1')).metadata).toEqual({ rev: 11 });

    // 6. Workflow Job F audit rejects missing BASELINE_KV_MODELS_PUBLIC_SHA256 verification
    const fsMod = 'node:fs/promises';
    const fs = (await import(fsMod)) as { readFile(p: URL, enc: 'utf8'): Promise<string> };
    const wfYaml = await fs.readFile(new URL('../../.github/workflows/phase1b-staging-verify.yml', import.meta.url), 'utf8');
    const jobF = extractJobBlock(wfYaml, 'job_f_post_run_lockdown');
    expect(() => auditJobFFailClosedParsingAndParity(jobF.replaceAll('BASELINE_KV_MODELS_PUBLIC_SHA256', 'OMIT_SHA'))).toThrow(
      /JOB_F_MISSING_KV_VALUE_PARITY/,
    );
  });

  it('Pass 2 — Finding 2: enforces deterministic hosting_metrics ownership, preserves concurrent/pre-existing metrics across normal runs, partial failures, crash recovery, and fails closed on uncertain ownership', async () => {
    const bundle = await createTestEnv({
      ENVIRONMENT: 'staging',
      CF_ANALYTICS_TOKEN: 'cf-test-analytics-token',
      CF_ACCOUNT_ID: 'cf-test-acc',
    });
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    const d1 = createSqliteD1Executor(bundle);
    const kv = createMemoryKvCleanupAdapter(bundle.kv);
    const client = new PacedAdminClient({
      baseUrl: 'https://relaynest-staging.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      transport: createAppTransport(app, bundle),
      minIntervalMs: 0,
    });
    bundle.db.db.exec(`UPDATE settings SET value_json = '500' WHERE key = 'admin.default_rate_limit_per_min';`);

    // Seed a pre-existing metric even inside the current timestamp window
    const nowTs = Date.now();
    bundle.db.db.exec(`
      INSERT INTO hosting_metrics (id, metric_name, metric_value, unit, status, source, coverage, observed_at)
      VALUES ('hm_preexisting_now', 'worker_requests_daily', 10, 'requests', 'cloudflare_reported', 'pre', 'account_wide', ${nowTs});
    `);

    // 1. Job C (enableAnalyticsRefreshTest: false) inserts explicit hmt_p1b_* while concurrent external metric appears at Date.now()
    let injectedConcurrent = false;
    const concurrentInjectingD1: D1Executor = {
      ...d1,
      async execute(sql: string) {
        await d1.execute(sql);
        if (!injectedConcurrent && sql.includes('INSERT INTO hosting_metrics')) {
          injectedConcurrent = true;
          bundle.db.db.exec(`
            INSERT INTO hosting_metrics (id, metric_name, metric_value, unit, status, source, coverage, observed_at)
            VALUES ('hm_external_concurrent_now', 'worker_requests_daily', 777, 'requests', 'cloudflare_reported', 'external_cron', 'account_wide', ${Date.now()});
          `);
        }
      },
    };
    const resC = await runJobCAdminTests(client, concurrentInjectingD1, {
      enableAnalyticsRefreshTest: false,
      kv,
    });
    expect(resC.passed).toContain('hosting_worker_subrequests_daily');
    expect(injectedConcurrent).toBe(true);
    const survivingRows = bundle.db.db
      .prepare(`SELECT id FROM hosting_metrics ORDER BY id ASC;`)
      .all() as Array<{ id: string }>;
    expect(survivingRows.map((r) => r.id)).toEqual(['hm_external_concurrent_now', 'hm_preexisting_now']);

    // 2. Partial failure cleanup preserves concurrent external metric while deleting owned explicit hmt_p1b_*
    const partialTracker = new CleanupTracker(client, d1, { jobName: 'c', kv });
    partialTracker.markStart();
    await partialTracker.snapshotBaselineExternalState(['models:public:v1']);
    const ownedPartialId = 'hmt_p1b_partial_owned';
    partialTracker.hostingMetricIds.add(ownedPartialId);
    await partialTracker.flushJournal('staging.verify.in_progress');
    bundle.db.db.exec(`
      INSERT INTO hosting_metrics (id, metric_name, metric_value, unit, status, source, coverage, observed_at)
      VALUES
        ('${ownedPartialId}', 'worker_subrequests_daily', 321, 'subrequests', 'cloudflare_reported', 'cf', 'account_wide', ${Date.now()}),
        ('hm_external_after_partial', 'worker_subrequests_daily', 888, 'subrequests', 'cloudflare_reported', 'external', 'account_wide', ${Date.now()});
    `);
    await partialTracker.cleanupAll();
    const afterPartialIds = (
      bundle.db.db.prepare(`SELECT id FROM hosting_metrics ORDER BY id ASC;`).all() as Array<{ id: string }>
    ).map((r) => r.id);
    expect(afterPartialIds).toEqual([
      'hm_external_after_partial',
      'hm_external_concurrent_now',
      'hm_preexisting_now',
    ]);

    // 3. Uncertain ownership during enableAnalyticsRefreshTest: true fails closed WITHOUT deleting concurrent/ambiguous rows
    bundle.db.db.exec(`UPDATE hosting_metrics SET observed_at = ${Date.now() - 120_000};`);
    mockFetch.setDefault((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://api.cloudflare.com/client/v4/graphql') {
        // Inject an unattributable concurrent metric while refresh executes
        bundle.db.db.exec(`
          INSERT INTO hosting_metrics (id, metric_name, metric_value, unit, status, source, coverage, observed_at)
          VALUES ('hm_ambiguous_race', 'worker_requests_daily', 555, 'requests', 'cloudflare_reported', 'cloudflare_api', 'account_wide', ${Date.now()});
        `);
        return jsonResponse({
          data: {
            viewer: {
              accounts: [
                {
                  workersInvocationsAdaptive: [
                    { sum: { requests: 120, errors: 1, subrequests: 250 }, quantiles: { cpuTimeP50: 4.5 } },
                  ],
                },
              ],
            },
          },
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    await expect(
      runJobCAdminTests(client, d1, { enableAnalyticsRefreshTest: true, kv }),
    ).rejects.toThrow(/HOSTING_METRIC_OWNERSHIP_UNCERTAIN/);
    const rowAfterAmbiguous = bundle.db.db
      .prepare(`SELECT id FROM hosting_metrics WHERE id = 'hm_ambiguous_race';`)
      .get() as { id: string } | undefined;
    expect(rowAfterAmbiguous?.id).toBe('hm_ambiguous_race');

    // 4. Crash recovery when hostingRefreshInFlight=true fails closed and preserves unattributed hosting_metrics
    const inflightCrashTracker = new CleanupTracker(client, d1, {
      runId: 'p1b_hm_inflight_crash',
      jobName: 'c',
      kv,
    });
    inflightCrashTracker.markStart();
    await inflightCrashTracker.snapshotBaselineExternalState(['models:public:v1']);
    inflightCrashTracker.markHostingRefreshInFlight(afterPartialIds.concat(['hm_ambiguous_race']));
    await inflightCrashTracker.flushJournal('staging.verify.in_progress');
    bundle.db.db.exec(`
      INSERT INTO hosting_metrics (id, metric_name, metric_value, unit, status, source, coverage, observed_at)
      VALUES ('hm_crashed_unattributed', 'worker_errors_daily', 9, 'errors', 'cloudflare_reported', 'cloudflare_api', 'account_wide', ${Date.now()});
    `);
    await expect(
      recoverIncompleteRun(client, d1, {
        targetRunId: 'p1b_hm_inflight_crash',
        ownerAuthorized: true,
        preserveEvidence: () => {},
        kv,
      }),
    ).rejects.toThrow(/HOSTING_METRIC_OWNERSHIP_UNCERTAIN/);
    const preservedCrashedMetric = bundle.db.db
      .prepare(`SELECT id FROM hosting_metrics WHERE id = 'hm_crashed_unattributed';`)
      .get() as { id: string } | undefined;
    expect(preservedCrashedMetric?.id).toBe('hm_crashed_unattributed');
  });

  it('Pass 2 — Finding 3: independently verifies runtime E1/E2/E3 write counts, exact effectiveUsed & streaming upgrade bounds, legacySeedFloor, and unexpected mid-step growth guards', async () => {
    // 1. Verify planner constants match runtime formulas in d1-write-accounting.ts directly
    expect(
      computeGatewayWorstCaseReservation({
        maxAttempts: 3,
        stage: 0,
        isStreaming: false,
        streamMaxDurationMs: 600_000,
        heartbeatIntervalMs: 60_000,
      }),
    ).toBe(JOB_E_RESERVE_NON_STREAM_WRITES); // 92
    expect(computeMaxHeartbeatWrites(600_000, 60_000)).toBe(JOB_E_STREAM_UPGRADE_HEARTBEAT_WRITES); // 22
    expect(JOB_E_MAX_PEAK_RESERVE_PATH).toBe(
      JOB_E_WORST_CASE_SETTLED_E1_WRITES +
        JOB_E_WORST_CASE_SETTLED_E2_WRITES +
        JOB_E_RESERVE_NON_STREAM_WRITES +
        JOB_E_STREAM_UPGRADE_HEARTBEAT_WRITES,
    ); // 45 + 50 + 92 + 22 = 209
    expect(JOB_E_MAX_PREEXISTING_EFFECTIVE_WRITES + JOB_E_MAX_PEAK_RESERVE_PATH).toBeLessThanOrEqual(
      JOB_E_HARD_STOP_CAP,
    ); // 80 + 209 = 289 <= 298

    // 2. Measure actual runtime settled writes for E1 and E2 against real SQLite + WriteBudgetService
    const bundle = await createTestEnv({ ENVIRONMENT: 'staging' });
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    const d1 = createSqliteD1Executor(bundle);
    const kv = createMemoryKvCleanupAdapter(bundle.kv);
    const client = new PacedAdminClient({
      baseUrl: 'https://relaynest-staging.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      transport: createAppTransport(app, bundle),
      minIntervalMs: 0,
    });
    const todayUtc = new Date().toISOString().slice(0, 10);
    bundle.db.db.exec(`UPDATE settings SET value_json = '500' WHERE key = 'admin.default_rate_limit_per_min';`);
    installStagingMockResponses(mockFetch);

    // Inspect E1 & E2 deltas via non-mutating d1.query observer
    const observedSnapshots: number[] = [];
    const estimatedSnapshots: number[] = [];
    const spyD1: D1Executor = {
      ...d1,
      async query<T extends Record<string, unknown>>(sql: string): Promise<T[]> {
        const res = await d1.query<T>(sql);
        if (sql.includes('FROM d1_write_budget_daily WHERE utc_date') && res[0] && 'observed_writes' in res[0] && 'reserved_writes' in res[0]) {
          observedSnapshots.push(Number((res[0] as Record<string, unknown>).observed_writes));
          estimatedSnapshots.push(Number((res[0] as Record<string, unknown>).estimated_writes ?? 0));
        }
        return res;
      },
    };
    const res = await runJobED1BudgetTests(client, spyD1, {
      mockBaseUrl: 'https://mock.relaynest.test',
      isolatedStagingConfirmed: true,
      kv,
    });
    expect(res.passed).toHaveLength(5);
    // observedSnapshots: [1: E1 post, 2: E2 post, 3: preE3, 4: postE3, 5: post-E5 hardStop]
    const e1Est = estimatedSnapshots[0]!;
    const e2EstDelta = estimatedSnapshots[1]! - estimatedSnapshots[0]!;
    const e3EstDelta = estimatedSnapshots[3]! - estimatedSnapshots[2]!;
    expect(e1Est).toBeGreaterThan(0);
    expect(e1Est).toBeLessThanOrEqual(JOB_E_WORST_CASE_SETTLED_E1_WRITES);
    expect(e2EstDelta).toBeGreaterThan(0);
    expect(e2EstDelta).toBeLessThanOrEqual(JOB_E_WORST_CASE_SETTLED_E2_WRITES);
    expect(e3EstDelta).toBeLessThanOrEqual(JOB_E_RESERVE_NON_STREAM_WRITES + JOB_E_STREAM_UPGRADE_HEARTBEAT_WRITES);

    // 3. legacySeedFloor exceeds 80 even with 0 rows in d1_write_budget_daily -> aborts precheck!
    bundle.db.db.exec(`
      INSERT INTO gateway_clients (id, label, key_prefix, key_last4, key_hash, enabled, created_at)
      VALUES ('leg_cli', 'Legacy', 'rn_lg', '9999', 'hash_lg', 1, ${Date.now()});
    `);
    for (let i = 0; i < 14; i += 1) {
      // 14 * 6 = 84 > 80
      bundle.db.db.exec(`
        INSERT INTO gateway_requests (id, client_id, model_requested, model_resolved, status, http_status, attempts, error_code, duration_ms, created_at)
        VALUES ('leg_rq_${i}', 'leg_cli', 'm', 'm', 'success', 200, 1, NULL, 5, ${Date.now()});
      `);
    }
    await expect(
      runJobED1BudgetTests(client, d1, {
        mockBaseUrl: 'https://mock.relaynest.test',
        isolatedStagingConfirmed: true,
        kv,
      }),
    ).rejects.toThrow(/ABORT_BUDGET_PRECHECK_EXCEEDED/);

    // 4. Mid-run E1 bound exceeded (> 45) aborts fail-closed before E2 and cleans up
    bundle.db.db.exec(`DELETE FROM gateway_requests WHERE client_id = 'leg_cli'; DELETE FROM gateway_clients WHERE id = 'leg_cli';`);
    const spikeE1D1: D1Executor = {
      ...d1,
      async query<T extends Record<string, unknown>>(sql: string): Promise<T[]> {
        if (sql.includes('SELECT reserved_writes, observed_writes, estimated_writes')) {
          return [{ reserved_writes: 0, observed_writes: 46, estimated_writes: 46 }] as unknown as T[];
        }
        return d1.query<T>(sql);
      },
    };
    await expect(
      runJobED1BudgetTests(client, spikeE1D1, {
        mockBaseUrl: 'https://mock.relaynest.test',
        isolatedStagingConfirmed: true,
        kv,
      }),
    ).rejects.toThrow(/ABORT_UNEXPECTED_WRITE_GROWTH.*E1 settled writes/);
    expect(tableCount(bundle, 'providers')).toBe(0);
    expect(tableCount(bundle, 'd1_write_reservations')).toBe(0);

    // 5. Cleanup of todayUtc row added by gateway execution keeps remaining count at 0 when today started absent
    const leftoverDaily = bundle.db.db
      .prepare(`SELECT utc_date FROM d1_write_budget_daily WHERE utc_date = ?;`)
      .get(todayUtc);
    expect(leftoverDaily).toBeUndefined();
  });

  it('Pass 3 — Scenarios A–D & G: detects expiration/metadata drift on identical values, compares null vs safe-integer expirations strictly, and restores exact value/metadata/expiration', async () => {
    const bundle = await createTestEnv({ ENVIRONMENT: 'staging' });
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    const d1 = createSqliteD1Executor(bundle);
    const spy: { puts: Array<{ key: string; entry: unknown }>; deletes: string[] } = { puts: [], deletes: [] };
    const kvAdapter = createMemoryKvCleanupAdapter(bundle.kv, spy);
    const client = new PacedAdminClient({
      baseUrl: 'https://relaynest-staging.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      transport: createAppTransport(app, bundle),
      minIntervalMs: 0,
    });
    bundle.db.db.exec(`UPDATE settings SET value_json = '500' WHERE key = 'admin.default_rate_limit_per_min';`);

    const nowSec = Math.floor(Date.now() / 1000);
    const exp0 = nowSec + 1200;
    const exp1 = nowSec + 2400;
    const val0 = JSON.stringify({ object: 'list', data: [{ id: 'gpt-4o-mini' }] });
    const val0Sha = await sha256TextHex(val0);

    // Fingerprint & expiration normalization unit invariants
    expect(normalizeKvExpiration(null)).toBeNull();
    expect(normalizeKvExpiration(undefined)).toBeNull();
    expect(normalizeKvExpiration(exp0)).toBe(exp0);
    expect(() => normalizeKvExpiration(-1)).toThrow(/KV_EXPIRATION_INVALID/);
    expect(() => normalizeKvExpiration(12.5)).toThrow(/KV_EXPIRATION_INVALID/);

    const fpNull = await computeKvSnapshotFingerprint({ exists: true, valueSha256: val0Sha, metadata: null, expiration: null });
    const fpExp0 = await computeKvSnapshotFingerprint({ exists: true, valueSha256: val0Sha, metadata: null, expiration: exp0 });
    const fpExp1 = await computeKvSnapshotFingerprint({ exists: true, valueSha256: val0Sha, metadata: null, expiration: exp1 });
    const fpMetaA = await computeKvSnapshotFingerprint({ exists: true, valueSha256: val0Sha, metadata: { a: 1, b: 2 }, expiration: exp0 });
    const fpMetaB = await computeKvSnapshotFingerprint({ exists: true, valueSha256: val0Sha, metadata: { b: 2, a: 1 }, expiration: exp0 });
    const fpAbsent = await computeKvSnapshotFingerprint({ exists: false });
    expect(fpNull).not.toBe(fpExp0);
    expect(fpExp0).not.toBe(fpExp1);
    expect(fpExp0).not.toBe(fpMetaA);
    expect(fpMetaA).toBe(fpMetaB);
    expect(fpAbsent).not.toBe(fpNull);

    // Scenario A: Same value, changed expiration (exp0 -> exp1, exp0 -> null, and null -> exp1)
    await bundle.kv.put('models:public:v1', val0, { expiration: exp0 });
    const trackerA1 = new CleanupTracker(client, d1, { jobName: 'c', kv: kvAdapter });
    trackerA1.markStart();
    await trackerA1.snapshotBaselineExternalState(['models:public:v1']);
    trackerA1.trackKvKey('models:public:v1');
    await bundle.kv.put('models:public:v1', val0, { expiration: exp1 }); // external expiration-only edit
    await expect(trackerA1.cleanupAll()).rejects.toThrow(/CONCURRENT_KV_MODIFICATION_DETECTED/);
    expect((await kvAdapter.getSnapshot('models:public:v1')).expiration).toBe(exp1);

    // exp0 -> null external edit must also be detected and never skipped/overwritten
    await bundle.kv.put('models:public:v1', val0, { expiration: exp0 });
    const trackerA2 = new CleanupTracker(client, d1, { jobName: 'c', kv: kvAdapter });
    trackerA2.markStart();
    await trackerA2.snapshotBaselineExternalState(['models:public:v1']);
    trackerA2.trackKvKey('models:public:v1');
    await bundle.kv.put('models:public:v1', val0); // cleared expiration to null externally
    await expect(trackerA2.cleanupAll()).rejects.toThrow(/CONCURRENT_KV_MODIFICATION_DETECTED/);
    expect((await kvAdapter.getSnapshot('models:public:v1')).expiration).toBeNull();

    // null baseline -> test-generated expiration exp1 -> restores back to null
    await bundle.kv.put('models:public:v1', val0);
    const trackerA3 = new CleanupTracker(client, d1, { jobName: 'c', kv: kvAdapter });
    trackerA3.markStart();
    await trackerA3.snapshotBaselineExternalState(['models:public:v1']);
    trackerA3.markKvMutatedInTest('models:public:v1', 'write_in_flight');
    await bundle.kv.put('models:public:v1', val0, { expiration: exp1 });
    await trackerA3.recordPostMutationKvSnapshot('models:public:v1');
    await trackerA3.cleanupAll();
    const afterA3 = await kvAdapter.getSnapshot('models:public:v1');
    expect(afterA3.value).toBe(val0);
    expect(afterA3.metadata).toBeNull();
    expect(afterA3.expiration).toBeNull();

    // Scenario B: Same value, changed metadata (external rejects; test-generated restores)
    await bundle.kv.put('models:public:v1', val0, { metadata: { rev: 1, tag: 'base' } });
    const trackerBExt = new CleanupTracker(client, d1, { jobName: 'c', kv: kvAdapter });
    trackerBExt.markStart();
    await trackerBExt.snapshotBaselineExternalState(['models:public:v1']);
    trackerBExt.trackKvKey('models:public:v1');
    await bundle.kv.put('models:public:v1', val0, { metadata: { rev: 2, tag: 'ext' } });
    await expect(trackerBExt.cleanupAll()).rejects.toThrow(/CONCURRENT_KV_MODIFICATION_DETECTED/);
    expect((await kvAdapter.getSnapshot('models:public:v1')).metadata).toEqual({ rev: 2, tag: 'ext' });

    await bundle.kv.put('models:public:v1', val0, { metadata: { rev: 1, tag: 'base' } });
    const trackerBTest = new CleanupTracker(client, d1, { jobName: 'c', kv: kvAdapter });
    trackerBTest.markStart();
    await trackerBTest.snapshotBaselineExternalState(['models:public:v1']);
    trackerBTest.markKvMutatedInTest('models:public:v1', 'write_in_flight');
    await bundle.kv.put('models:public:v1', val0, { metadata: { rev: 9, tag: 'test' } });
    await trackerBTest.recordPostMutationKvSnapshot('models:public:v1');
    await trackerBTest.cleanupAll();
    const afterB = await kvAdapter.getSnapshot('models:public:v1');
    expect(afterB.value).toBe(val0);
    expect(afterB.metadata).toEqual({ rev: 1, tag: 'base' });
    expect(afterB.expiration).toBeNull();

    // Scenario C: Same value and metadata, changed expiration vs unchanged equivalent key order
    await bundle.kv.put('models:public:v1', val0, { metadata: { origin: 'pre', rev: 5 }, expiration: exp0 });
    spy.puts.length = 0;
    const trackerCUnchanged = new CleanupTracker(client, d1, { jobName: 'c', kv: kvAdapter });
    trackerCUnchanged.markStart();
    await trackerCUnchanged.snapshotBaselineExternalState(['models:public:v1']);
    trackerCUnchanged.trackKvKey('models:public:v1');
    // Re-write exact same value & expiration with differently ordered metadata keys -> unchangedValue skips put
    await bundle.kv.put('models:public:v1', val0, { metadata: { rev: 5, origin: 'pre' }, expiration: exp0 });
    await trackerCUnchanged.cleanupAll();
    expect(spy.puts.length).toBe(0);

    const trackerCChangedExp = new CleanupTracker(client, d1, { jobName: 'c', kv: kvAdapter });
    trackerCChangedExp.markStart();
    await trackerCChangedExp.snapshotBaselineExternalState(['models:public:v1']);
    trackerCChangedExp.markKvMutatedInTest('models:public:v1', 'write_in_flight');
    await bundle.kv.put('models:public:v1', val0, { metadata: { origin: 'pre', rev: 5 }, expiration: exp1 });
    await trackerCChangedExp.recordPostMutationKvSnapshot('models:public:v1');
    await trackerCChangedExp.cleanupAll();
    expect(spy.puts.length).toBe(1);
    const afterC = await kvAdapter.getSnapshot('models:public:v1');
    expect(afterC.value).toBe(val0);
    expect(afterC.metadata).toEqual({ origin: 'pre', rev: 5 });
    expect(afterC.expiration).toBe(exp0);

    // Scenario D: Test-generated expiration modification records testWrittenExpiration & testWrittenFingerprint
    await bundle.kv.put('models:public:v1', val0, { metadata: { env: 'staging' }, expiration: exp0 });
    const trackerD = new CleanupTracker(client, d1, { jobName: 'd', kv: kvAdapter });
    trackerD.markStart();
    await trackerD.snapshotBaselineExternalState(['models:public:v1']);
    trackerD.markKvMutatedInTest('models:public:v1', 'write_in_flight');
    await bundle.kv.put('models:public:v1', val0, { metadata: { env: 'staging' }, expiration: exp1 });
    await trackerD.recordPostMutationKvSnapshot('models:public:v1');
    const kvEntryD = trackerD.toManifest().baselineKvSnapshots?.find((k) => k.key === 'models:public:v1');
    expect(kvEntryD?.testWrittenExpiration).toBe(exp1);
    expect(typeof kvEntryD?.testWrittenFingerprint).toBe('string');
    await trackerD.cleanupAll();
    const afterD = await kvAdapter.getSnapshot('models:public:v1');
    expect(afterD.value).toBe(val0);
    expect(afterD.metadata).toEqual({ env: 'staging' });
    expect(afterD.expiration).toBe(exp0);

    // Scenario G: Cloudflare KV adapter faithful restoration of value, metadata, and expiration (both exp0 and null)
    let cfPhase: 'baseline_with_exp' | 'after_test_exp_only_edit' = 'baseline_with_exp';
    const cfPutCalls: Array<{ url: string; body: string }> = [];
    const cfAdapter = createCloudflareKvAdapter({
      accountId: 'cf-acc-pass3',
      kvNamespaceId: 'cf-kv-pass3',
      apiToken: 'cf-tok-pass3',
      transport: {
        async request(url, init) {
          if (url.endsWith('/values/models%3Apublic%3Av1') && init.method === 'GET') {
            return { status: 200, headers: new Headers(), text: val0, json: null };
          }
          if (url.includes('/keys?prefix=models%3Apublic%3Av1') && init.method === 'GET') {
            return {
              status: 200,
              headers: new Headers(),
              text: '{}',
              json: {
                success: true,
                result: [
                  {
                    name: 'models:public:v1',
                    expiration: cfPhase === 'baseline_with_exp' ? exp0 : exp1,
                    metadata: { origin: 'cf-pre', v: 3 },
                  },
                ],
                result_info: {},
              },
            };
          }
          if (url.includes('/values/models%3Apublic%3Av1') && init.method === 'PUT') {
            cfPutCalls.push({ url, body: String(init.body ?? '') });
            return { status: 200, headers: new Headers(), text: '{"success":true}', json: { success: true } };
          }
          return { status: 404, headers: new Headers(), text: '{}', json: { success: false } };
        },
      },
    });
    const trackerG = new CleanupTracker(client, d1, { jobName: 'c', kv: cfAdapter });
    trackerG.markStart();
    await trackerG.snapshotBaselineExternalState(['models:public:v1']);
    trackerG.markKvMutatedInTest('models:public:v1', 'write_in_flight');
    cfPhase = 'after_test_exp_only_edit';
    await trackerG.recordPostMutationKvSnapshot('models:public:v1');
    await trackerG.cleanupAll();
    expect(cfPutCalls.length).toBe(1);
    expect(cfPutCalls[0]!.url).toContain(`?expiration=${exp0}`);
    expect(cfPutCalls[0]!.body).toContain(val0);
    expect(cfPutCalls[0]!.body).toContain('{"origin":"cf-pre","v":3}');
  });

  it('Pass 3 — Scenarios E, F, I, J: enforces composite snapshot fingerprint ownership and refuses to overwrite or delete external concurrent value/metadata/expiration changes', async () => {
    const bundle = await createTestEnv({ ENVIRONMENT: 'staging' });
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    const d1 = createSqliteD1Executor(bundle);
    const kvAdapter = createMemoryKvCleanupAdapter(bundle.kv);
    const client = new PacedAdminClient({
      baseUrl: 'https://relaynest-staging.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      transport: createAppTransport(app, bundle),
      minIntervalMs: 0,
    });
    bundle.db.db.exec(`UPDATE settings SET value_json = '500' WHERE key = 'admin.default_rate_limit_per_min';`);

    const nowSec = Math.floor(Date.now() / 1000);
    const exp0 = nowSec + 1000;
    const expTest = nowSec + 1500;
    const expExt = nowSec + 2500;
    const val0 = JSON.stringify({ v: 'baseline' });
    const valTest = JSON.stringify({ v: 'test-written' });
    const valExt = JSON.stringify({ v: 'external-written' });

    // Scenario E: External concurrent expiration modification AFTER test rewrite (same valueSha256 & metadata, altered expiration)
    await bundle.kv.put('models:public:v1', val0, { metadata: { src: 'init' }, expiration: exp0 });
    const trackerE = new CleanupTracker(client, d1, { jobName: 'c', kv: kvAdapter });
    trackerE.markStart();
    await trackerE.snapshotBaselineExternalState(['models:public:v1']);
    trackerE.markKvMutatedInTest('models:public:v1', 'write_in_flight');
    await bundle.kv.put('models:public:v1', valTest, { metadata: { src: 'test' }, expiration: expTest });
    await trackerE.recordPostMutationKvSnapshot('models:public:v1');
    // External writer preserves valTest & metadata { src: 'test' } so valueSha256 matches testWrittenSha256, but alters expiration!
    await bundle.kv.put('models:public:v1', valTest, { metadata: { src: 'test' }, expiration: expExt });
    await expect(trackerE.cleanupAll()).rejects.toThrow(/CONCURRENT_KV_MODIFICATION_DETECTED/);
    const preservedE = await kvAdapter.getSnapshot('models:public:v1');
    expect(preservedE.value).toBe(valTest);
    expect(preservedE.expiration).toBe(expExt);

    // Scenario F: External concurrent metadata modification AFTER test rewrite (same valueSha256 & expiration, altered metadata)
    await bundle.kv.put('models:public:v1', val0, { metadata: { src: 'init' }, expiration: exp0 });
    const trackerF = new CleanupTracker(client, d1, { jobName: 'c', kv: kvAdapter });
    trackerF.markStart();
    await trackerF.snapshotBaselineExternalState(['models:public:v1']);
    trackerF.markKvMutatedInTest('models:public:v1', 'write_in_flight');
    await bundle.kv.put('models:public:v1', valTest, { metadata: { src: 'test' }, expiration: expTest });
    await trackerF.recordPostMutationKvSnapshot('models:public:v1');
    await bundle.kv.put('models:public:v1', valTest, { metadata: { src: 'external-tamper' }, expiration: expTest });
    await expect(trackerF.cleanupAll()).rejects.toThrow(/CONCURRENT_KV_MODIFICATION_DETECTED/);
    const preservedF = await kvAdapter.getSnapshot('models:public:v1');
    expect(preservedF.metadata).toEqual({ src: 'external-tamper' });
    expect(preservedF.expiration).toBe(expTest);

    // Scenario I: Pre-absent key created externally (including external overwrite matching valTest SHA-256 with altered expiration/metadata)
    await bundle.kv.delete('models:public:v1');
    const trackerI1 = new CleanupTracker(client, d1, { jobName: 'c', kv: kvAdapter });
    trackerI1.markStart();
    await trackerI1.snapshotBaselineExternalState(['models:public:v1']);
    trackerI1.trackKvKey('models:public:v1');
    await bundle.kv.put('models:public:v1', valExt, { metadata: { owner: 'other' }, expiration: expExt });
    await expect(trackerI1.cleanupAll()).rejects.toThrow(/CONCURRENT_KV_MODIFICATION_DETECTED/);
    expect((await kvAdapter.getSnapshot('models:public:v1')).value).toBe(valExt);

    await bundle.kv.delete('models:public:v1');
    const trackerI2 = new CleanupTracker(client, d1, { jobName: 'c', kv: kvAdapter });
    trackerI2.markStart();
    await trackerI2.snapshotBaselineExternalState(['models:public:v1']);
    trackerI2.markKvMutatedInTest('models:public:v1', 'write_in_flight');
    await bundle.kv.put('models:public:v1', valTest, { metadata: { owner: 'test' }, expiration: expTest });
    await trackerI2.recordPostMutationKvSnapshot('models:public:v1');
    // External writer overwrites with identical valueSha256 but modified expiration
    await bundle.kv.put('models:public:v1', valTest, { metadata: { owner: 'test' }, expiration: expExt });
    await expect(trackerI2.cleanupAll()).rejects.toThrow(/CONCURRENT_KV_MODIFICATION_DETECTED/);
    expect((await kvAdapter.getSnapshot('models:public:v1')).exists).toBe(true);
    expect((await kvAdapter.getSnapshot('models:public:v1')).expiration).toBe(expExt);

    // Pre-absent key genuinely owned by test (untouched externally) is deleted cleanly
    await bundle.kv.delete('models:public:v1');
    const trackerI3 = new CleanupTracker(client, d1, { jobName: 'c', kv: kvAdapter });
    trackerI3.markStart();
    await trackerI3.snapshotBaselineExternalState(['models:public:v1']);
    trackerI3.markKvMutatedInTest('models:public:v1', 'write_in_flight');
    await bundle.kv.put('models:public:v1', valTest, { metadata: { owner: 'test' }, expiration: expTest });
    await trackerI3.recordPostMutationKvSnapshot('models:public:v1');
    await trackerI3.cleanupAll();
    expect((await kvAdapter.getSnapshot('models:public:v1')).exists).toBe(false);

    // Scenario J: Pre-existing key deleted by test restores full baseline (value, metadata, expiration),
    // while unattributed external deletion fails closed
    await bundle.kv.put('models:public:v1', val0, { metadata: { rev: 42 }, expiration: exp0 });
    const trackerJ1 = new CleanupTracker(client, d1, { jobName: 'c', kv: kvAdapter });
    trackerJ1.markStart();
    await trackerJ1.snapshotBaselineExternalState(['models:public:v1']);
    trackerJ1.markKvMutatedInTest('models:public:v1', 'invalidated');
    await bundle.kv.delete('models:public:v1');
    await trackerJ1.cleanupAll();
    const afterJ1 = await kvAdapter.getSnapshot('models:public:v1');
    expect(afterJ1.value).toBe(val0);
    expect(afterJ1.metadata).toEqual({ rev: 42 });
    expect(afterJ1.expiration).toBe(exp0);

    // Deleting key and calling recordPostMutationKvSnapshot also records test deletion and restores cleanly
    await bundle.kv.put('models:public:v1', val0, { metadata: { rev: 43 }, expiration: exp0 });
    const trackerJ2 = new CleanupTracker(client, d1, { jobName: 'c', kv: kvAdapter });
    trackerJ2.markStart();
    await trackerJ2.snapshotBaselineExternalState(['models:public:v1']);
    await bundle.kv.delete('models:public:v1');
    await trackerJ2.recordPostMutationKvSnapshot('models:public:v1');
    await trackerJ2.cleanupAll();
    const afterJ2 = await kvAdapter.getSnapshot('models:public:v1');
    expect(afterJ2.value).toBe(val0);
    expect(afterJ2.metadata).toEqual({ rev: 43 });
    expect(afterJ2.expiration).toBe(exp0);

    // External deletion when test only tracked key (never invalidated) or only marked write_in_flight fails closed
    await bundle.kv.put('models:public:v1', val0, { metadata: { rev: 44 }, expiration: exp0 });
    const trackerJExtDel = new CleanupTracker(client, d1, { jobName: 'c', kv: kvAdapter });
    trackerJExtDel.markStart();
    await trackerJExtDel.snapshotBaselineExternalState(['models:public:v1']);
    trackerJExtDel.markKvMutatedInTest('models:public:v1', 'write_in_flight');
    await bundle.kv.delete('models:public:v1');
    await expect(trackerJExtDel.cleanupAll()).rejects.toThrow(/CONCURRENT_KV_MODIFICATION_DETECTED/);
    expect((await kvAdapter.getSnapshot('models:public:v1')).exists).toBe(false);
  });

  it('Pass 3 — Scenario H & J crash recovery: recoverIncompleteRun restores test-generated expiration-only changes and deleted pre-existing keys while failing closed on external expiration edits', async () => {
    const bundle = await createTestEnv({ ENVIRONMENT: 'staging' });
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    const d1 = createSqliteD1Executor(bundle);
    const kvAdapter = createMemoryKvCleanupAdapter(bundle.kv);
    const client = new PacedAdminClient({
      baseUrl: 'https://relaynest-staging.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      transport: createAppTransport(app, bundle),
      minIntervalMs: 0,
    });
    bundle.db.db.exec(`UPDATE settings SET value_json = '500' WHERE key = 'admin.default_rate_limit_per_min';`);

    const nowSec = Math.floor(Date.now() / 1000);
    const exp0 = nowSec + 1100;
    const expTest = nowSec + 1700;
    const expExt = nowSec + 2900;
    const val0 = JSON.stringify({ models: ['claude-haiku'] });

    // H1: Interrupted run with test-generated expiration-only change restores original value/metadata/expiration
    await bundle.kv.put('models:public:v1', val0, { metadata: { v: 1 }, expiration: exp0 });
    const crashTestExpTracker = new CleanupTracker(client, d1, { runId: 'p1b_exp_crash', jobName: 'c', kv: kvAdapter });
    crashTestExpTracker.markStart();
    await crashTestExpTracker.snapshotBaselineExternalState(['models:public:v1']);
    crashTestExpTracker.markKvMutatedInTest('models:public:v1', 'write_in_flight');
    await bundle.kv.put('models:public:v1', val0, { metadata: { v: 1 }, expiration: expTest });
    await crashTestExpTracker.recordPostMutationKvSnapshot('models:public:v1');
    await crashTestExpTracker.flushJournal('staging.verify.in_progress');

    let capturedEvidence: unknown = null;
    await recoverIncompleteRun(client, d1, {
      targetRunId: 'p1b_exp_crash',
      ownerAuthorized: true,
      preserveEvidence: (ev) => {
        capturedEvidence = ev;
      },
      kv: kvAdapter,
    });
    expect(capturedEvidence).not.toBeNull();
    const afterH1 = await kvAdapter.getSnapshot('models:public:v1');
    expect(afterH1.value).toBe(val0);
    expect(afterH1.metadata).toEqual({ v: 1 });
    expect(afterH1.expiration).toBe(exp0);

    // H2: External expiration-only change during interrupted run preserves evidence, fails closed, and leaves external TTL intact
    await bundle.kv.put('models:public:v1', val0, { metadata: { v: 2 }, expiration: exp0 });
    const crashExtExpTracker = new CleanupTracker(client, d1, { runId: 'p1b_exp_ext_crash', jobName: 'c', kv: kvAdapter });
    crashExtExpTracker.markStart();
    await crashExtExpTracker.snapshotBaselineExternalState(['models:public:v1']);
    crashExtExpTracker.trackKvKey('models:public:v1');
    await crashExtExpTracker.flushJournal('staging.verify.in_progress');
    await bundle.kv.put('models:public:v1', val0, { metadata: { v: 2 }, expiration: expExt });

    let capturedExtEvidence: unknown = null;
    await expect(
      recoverIncompleteRun(client, d1, {
        targetRunId: 'p1b_exp_ext_crash',
        ownerAuthorized: true,
        preserveEvidence: (ev) => {
          capturedExtEvidence = ev;
        },
        kv: kvAdapter,
      }),
    ).rejects.toThrow(/CONCURRENT_KV_MODIFICATION_DETECTED/);
    expect(capturedExtEvidence).not.toBeNull();
    expect((await kvAdapter.getSnapshot('models:public:v1')).expiration).toBe(expExt);
    const journalStillInProgress = bundle.db.db
      .prepare(`SELECT action FROM audit_events WHERE id = ?;`)
      .get('aud_p1b_exp_ext_crash') as { action: string } | undefined;
    expect(journalStillInProgress?.action).toBe('staging.verify.in_progress');
    bundle.db.db.exec(`DELETE FROM audit_events WHERE id = 'aud_p1b_exp_ext_crash';`);

    // H3: Crash recovery refuses overwrite when external actor modifies expiration AFTER test rewrite (same valueSha256 & metadata)
    await bundle.kv.put('models:public:v1', val0, { metadata: { v: 3 }, expiration: exp0 });
    const crashPostWriteExtTracker = new CleanupTracker(client, d1, { runId: 'p1b_exp_tamper', jobName: 'd', kv: kvAdapter });
    crashPostWriteExtTracker.markStart();
    await crashPostWriteExtTracker.snapshotBaselineExternalState(['models:public:v1']);
    crashPostWriteExtTracker.markKvMutatedInTest('models:public:v1', 'write_in_flight');
    await bundle.kv.put('models:public:v1', val0, { metadata: { v: 3 }, expiration: expTest });
    await crashPostWriteExtTracker.recordPostMutationKvSnapshot('models:public:v1');
    await crashPostWriteExtTracker.flushJournal('staging.verify.in_progress');
    await bundle.kv.put('models:public:v1', val0, { metadata: { v: 3 }, expiration: expExt });
    await expect(
      recoverIncompleteRun(client, d1, {
        targetRunId: 'p1b_exp_tamper',
        ownerAuthorized: true,
        preserveEvidence: () => {},
        kv: kvAdapter,
      }),
    ).rejects.toThrow(/CONCURRENT_KV_MODIFICATION_DETECTED/);
    expect((await kvAdapter.getSnapshot('models:public:v1')).expiration).toBe(expExt);
    bundle.db.db.exec(`DELETE FROM audit_events WHERE id = 'aud_p1b_exp_tamper';`);

    // J5: Crash recovery restores pre-existing key deleted by test with exact original value, metadata, and expiration
    await bundle.kv.put('models:public:v1', val0, { metadata: { v: 10 }, expiration: exp0 });
    const crashDelTracker = new CleanupTracker(client, d1, { runId: 'p1b_del_crash', jobName: 'd', kv: kvAdapter });
    crashDelTracker.markStart();
    await crashDelTracker.snapshotBaselineExternalState(['models:public:v1']);
    crashDelTracker.markKvMutatedInTest('models:public:v1', 'invalidated');
    await crashDelTracker.flushJournal('staging.verify.in_progress');
    await bundle.kv.delete('models:public:v1');

    await recoverIncompleteRun(client, d1, {
      targetRunId: 'p1b_del_crash',
      ownerAuthorized: true,
      preserveEvidence: () => {},
      kv: kvAdapter,
    });
    const afterJ5 = await kvAdapter.getSnapshot('models:public:v1');
    expect(afterJ5.value).toBe(val0);
    expect(afterJ5.metadata).toEqual({ v: 10 });
    expect(afterJ5.expiration).toBe(exp0);
  });

  it('Final Pre-CI Safety 1 — KV pagination fail-closed: handles page 1, final permitted page, complete pagination miss, cursor exceeding maxListPages, malformed responses, and API failures', async () => {
    const expFuture = Math.floor(Date.now() / 1000) + 1800;

    // 1. Key found on first page
    const page1Adapter = createCloudflareKvAdapter({
      accountId: 'acc',
      kvNamespaceId: 'kv1',
      apiToken: 'tok',
      transport: {
        async request(url) {
          if (url.includes('/values/')) {
            return { status: 200, headers: new Headers(), text: 'v1', json: null };
          }
          return {
            status: 200,
            headers: new Headers(),
            text: '{}',
            json: {
              success: true,
              result: [{ name: 'models:public:v1', expiration: expFuture, metadata: { p: 1 } }],
              result_info: { count: 1, cursor: '' },
            },
          };
        },
      },
    });
    const s1 = await page1Adapter.getSnapshot('models:public:v1');
    expect(s1.exists).toBe(true);
    expect(s1.expiration).toBe(expFuture);
    expect(s1.metadata).toEqual({ p: 1 });

    // 2. Key found on final permitted page (page 20 of default 20)
    let pageCalls = 0;
    const finalPageAdapter = createCloudflareKvAdapter({
      accountId: 'acc',
      kvNamespaceId: 'kv1',
      apiToken: 'tok',
      transport: {
        async request(url) {
          if (url.includes('/values/')) {
            return { status: 200, headers: new Headers(), text: 'v20', json: null };
          }
          pageCalls += 1;
          if (pageCalls < 20) {
            return {
              status: 200,
              headers: new Headers(),
              text: '{}',
              json: {
                success: true,
                result: [{ name: `models:public:v1:other:${pageCalls}` }],
                result_info: { cursor: `cur_${pageCalls}` },
              },
            };
          }
          return {
            status: 200,
            headers: new Headers(),
            text: '{}',
            json: {
              success: true,
              result: [{ name: 'models:public:v1', expiration: expFuture, metadata: { p: 20 } }],
              result_info: { cursor: '' },
            },
          };
        },
      },
    });
    const s20 = await finalPageAdapter.getSnapshot('models:public:v1');
    expect(pageCalls).toBe(20);
    expect(s20.value).toBe('v20');
    expect(s20.expiration).toBe(expFuture);
    expect(s20.metadata).toEqual({ p: 20 });

    // 3. Key not found after complete pagination -> MUST throw KV_METADATA_READ_FAILED (never return silent null metadata/TTL)
    const missingAfterComplete = createCloudflareKvAdapter({
      accountId: 'acc',
      kvNamespaceId: 'kv1',
      apiToken: 'tok',
      transport: {
        async request(url) {
          if (url.includes('/values/')) {
            return { status: 200, headers: new Headers(), text: 'stale-val', json: null };
          }
          if (!url.includes('cursor=')) {
            return {
              status: 200,
              headers: new Headers(),
              text: '{}',
              json: {
                success: true,
                result: [{ name: 'models:public:v1:suffix1' }],
                result_info: { cursor: 'c_end' },
              },
            };
          }
          return {
            status: 200,
            headers: new Headers(),
            text: '{}',
            json: {
              success: true,
              result: [{ name: 'models:public:v1:suffix2' }],
              result_info: {},
            },
          };
        },
      },
    });
    await expect(missingAfterComplete.getSnapshot('models:public:v1')).rejects.toThrow(/KV_METADATA_READ_FAILED/);

    // 4. Cursor remaining after maximum page count (20 pages exhausted while cursor still non-empty) -> throw KV_METADATA_READ_FAILED
    let cursorExhaustCalls = 0;
    const truncatedAdapter = createCloudflareKvAdapter({
      accountId: 'acc',
      kvNamespaceId: 'kv1',
      apiToken: 'tok',
      transport: {
        async request(url) {
          if (url.includes('/values/')) {
            return { status: 200, headers: new Headers(), text: 'v', json: null };
          }
          cursorExhaustCalls += 1;
          return {
            status: 200,
            headers: new Headers(),
            text: '{}',
            json: {
              success: true,
              result: [{ name: `models:public:v1:extra:${cursorExhaustCalls}` }],
              result_info: { cursor: `next_${cursorExhaustCalls}` },
            },
          };
        },
      },
    });
    await expect(truncatedAdapter.getSnapshot('models:public:v1')).rejects.toThrow(
      /KV_METADATA_READ_FAILED.*max page limit.*20.*continuation cursor/,
    );
    expect(cursorExhaustCalls).toBe(20);

    // 5. Malformed pagination responses (bad result_info, non-string cursor, bad item, duplicate cursor, success=false)
    for (const badJson of [
      { success: false, result: [] },
      { success: true, result: 'not-array' },
      { success: true, result: [null] },
      { success: true, result: [{ name: 123 }] },
      { success: true, result: [], result_info: 'bad' },
      { success: true, result: [], result_info: { cursor: 42 } },
      { success: true, result: [], result_info: { count: -1 } },
    ] as Array<Record<string, unknown>>) {
      const malformedAdapter = createCloudflareKvAdapter({
        accountId: 'acc',
        kvNamespaceId: 'kv1',
        apiToken: 'tok',
        transport: {
          async request(url) {
            if (url.includes('/values/')) {
              return { status: 200, headers: new Headers(), text: 'v', json: null };
            }
            return { status: 200, headers: new Headers(), text: '{}', json: badJson };
          },
        },
      });
      await expect(malformedAdapter.getSnapshot('models:public:v1')).rejects.toThrow(/KV_METADATA_READ_FAILED/);
    }

    // Duplicate cursor check
    const dupCursorAdapter = createCloudflareKvAdapter({
      accountId: 'acc',
      kvNamespaceId: 'kv1',
      apiToken: 'tok',
      transport: {
        async request(url) {
          if (url.includes('/values/')) {
            return { status: 200, headers: new Headers(), text: 'v', json: null };
          }
          return {
            status: 200,
            headers: new Headers(),
            text: '{}',
            json: { success: true, result: [], result_info: { cursor: 'loop_same' } },
          };
        },
      },
    });
    await expect(dupCursorAdapter.getSnapshot('models:public:v1')).rejects.toThrow(
      /KV_METADATA_READ_FAILED.*Duplicate continuation cursor/,
    );

    // 6. Pagination API failure (HTTP 403/500 on first or second page)
    let apiFailPage = 0;
    const apiFailAdapter = createCloudflareKvAdapter({
      accountId: 'acc',
      kvNamespaceId: 'kv1',
      apiToken: 'tok',
      transport: {
        async request(url) {
          if (url.includes('/values/')) {
            return { status: 200, headers: new Headers(), text: 'v', json: null };
          }
          apiFailPage += 1;
          if (apiFailPage === 1) {
            return {
              status: 200,
              headers: new Headers(),
              text: '{}',
              json: { success: true, result: [], result_info: { cursor: 'p2' } },
            };
          }
          return { status: 503, headers: new Headers(), text: 'unavailable', json: null };
        },
      },
    });
    await expect(apiFailAdapter.getSnapshot('models:public:v1')).rejects.toThrow(/KV_METADATA_READ_FAILED.*HTTP 503/);
  });

  it('Final Pre-CI Safety 2 — KV expiration preflight, natural expiration & 60s window cleanup guards, Job A/B/F workflow gates, and Job F natural-expiration vs data-loss distinction', async () => {
    const bundle = await createTestEnv({ ENVIRONMENT: 'staging' });
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    const d1 = createSqliteD1Executor(bundle);
    const spy: { puts: Array<{ key: string; entry: unknown }>; deletes: string[] } = { puts: [], deletes: [] };
    const kvAdapter = createMemoryKvCleanupAdapter(bundle.kv, spy);
    const client = new PacedAdminClient({
      baseUrl: 'https://relaynest-staging.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      transport: createAppTransport(app, bundle),
      minIntervalMs: 0,
    });
    bundle.db.db.exec(`UPDATE settings SET value_json = '500' WHERE key = 'admin.default_rate_limit_per_min';`);
    installStagingMockResponses(mockFetch);

    let mockNowMs = Math.floor(Date.now() / 1000) * 1000;
    const baseNowSec = Math.floor(mockNowMs / 1000);
    const val0 = JSON.stringify({ object: 'list', data: [{ id: 'gpt-4o-mini' }] });

    // 1. evaluateKvExpirationPreflight unit checks (per-job 900s default & pipeline 2100s default + null expiration)
    expect(DEFAULT_KV_MIN_REQUIRED_REMAINING_SECONDS).toBe(
      DEFAULT_KV_MAX_JOB_DURATION_SECONDS + 120 + CLOUDFLARE_KV_MIN_FUTURE_EXPIRATION_SECONDS + 120,
    );
    expect(
      evaluateKvExpirationPreflight({
        key: 'models:public:v1',
        exists: true,
        expiration: null,
        nowMs: mockNowMs,
      }),
    ).toMatchObject({ sufficient: true, reason: 'NO_EXPIRATION', remainingSeconds: null });

    expect(
      evaluateKvExpirationPreflight({
        key: 'models:public:v1',
        exists: true,
        expiration: baseNowSec + DEFAULT_KV_MIN_REQUIRED_REMAINING_SECONDS,
        nowMs: mockNowMs,
      }),
    ).toMatchObject({
      sufficient: true,
      reason: 'SUFFICIENT_REMAINING_LIFETIME',
      remainingSeconds: DEFAULT_KV_MIN_REQUIRED_REMAINING_SECONDS,
    });

    expect(
      evaluateKvExpirationPreflight({
        key: 'models:public:v1',
        exists: true,
        expiration: baseNowSec + DEFAULT_KV_MIN_REQUIRED_REMAINING_SECONDS - 1,
        nowMs: mockNowMs,
      }),
    ).toMatchObject({ sufficient: false, reason: 'INSUFFICIENT_REMAINING_LIFETIME' });

    expect(
      evaluateKvExpirationPreflight({
        key: 'models:public:v1',
        exists: true,
        expiration: baseNowSec + 50,
        nowMs: mockNowMs,
      }),
    ).toMatchObject({ sufficient: false, reason: 'WITHIN_CLOUDFLARE_60S_WINDOW' });

    expect(
      evaluateKvExpirationPreflight({
        key: 'models:public:v1',
        exists: true,
        expiration: baseNowSec - 5,
        nowMs: mockNowMs,
      }),
    ).toMatchObject({ sufficient: false, reason: 'ALREADY_EXPIRED' });

    // Pipeline budget (Job B pre-deploy): requires 1800 + 120 + 60 + 120 = 2100s
    expect(
      evaluateKvExpirationPreflight({
        key: 'models:public:v1',
        exists: true,
        expiration: baseNowSec + DEFAULT_KV_PIPELINE_MAX_DURATION_SECONDS + 300,
        maxJobDurationSeconds: DEFAULT_KV_PIPELINE_MAX_DURATION_SECONDS,
        nowMs: mockNowMs,
      }).sufficient,
    ).toBe(true);
    expect(
      evaluateKvExpirationPreflight({
        key: 'models:public:v1',
        exists: true,
        expiration: baseNowSec + DEFAULT_KV_PIPELINE_MAX_DURATION_SECONDS + 299,
        maxJobDurationSeconds: DEFAULT_KV_PIPELINE_MAX_DURATION_SECONDS,
        nowMs: mockNowMs,
      }).sufficient,
    ).toBe(false);

    // 2. Insufficient remaining TTL (300s) MUST abort Job C, Job D, Job E BEFORE any staging mutation AND never extend TTL
    const shortExp = baseNowSec + 300;
    await bundle.kv.put('models:public:v1', val0, { metadata: { src: 'short-ttl' }, expiration: shortExp });
    spy.puts.length = 0;

    await expect(
      runJobCAdminTests(client, d1, { enableAnalyticsRefreshTest: false, kv: kvAdapter, now: () => mockNowMs }),
    ).rejects.toThrow(/KV_EXPIRATION_PREFLIGHT_FAILED.*INSUFFICIENT_REMAINING_LIFETIME/);
    await expect(
      runJobDProviderTests(client, d1, {
        mockBaseUrl: 'https://mock.relaynest.test',
        kv: kvAdapter,
        now: () => mockNowMs,
      }),
    ).rejects.toThrow(/KV_EXPIRATION_PREFLIGHT_FAILED.*INSUFFICIENT_REMAINING_LIFETIME/);
    await expect(
      runJobED1BudgetTests(client, d1, {
        mockBaseUrl: 'https://mock.relaynest.test',
        isolatedStagingConfirmed: true,
        kv: kvAdapter,
        now: () => mockNowMs,
      }),
    ).rejects.toThrow(/KV_EXPIRATION_PREFLIGHT_FAILED.*INSUFFICIENT_REMAINING_LIFETIME/);

    expect(spy.puts.length).toBe(0);
    expect((await kvAdapter.getSnapshot('models:public:v1')).expiration).toBe(shortExp);
    expect(tableCount(bundle, 'providers')).toBe(0);
    expect(tableCount(bundle, 'audit_events')).toBe(0);

    // 3. Sufficient remaining TTL & null expiration allow Job C execution without modifying preflight TTL
    await bundle.kv.put('models:public:v1', val0, { metadata: { src: 'perm' } }); // null expiration
    const resNull = await runJobCAdminTests(client, d1, {
      enableAnalyticsRefreshTest: false,
      kv: kvAdapter,
      now: () => mockNowMs,
    });
    expect(resNull.passed.length).toBeGreaterThan(0);
    const snapNullAfter = await kvAdapter.getSnapshot('models:public:v1');
    expect(snapNullAfter.expiration).toBeNull();
    expect(snapNullAfter.metadata).toEqual({ src: 'perm' });

    const sufficientExp = baseNowSec + 1000;
    await bundle.kv.put('models:public:v1', val0, { metadata: { src: 'long-ttl' }, expiration: sufficientExp });
    spy.puts.length = 0;
    await runJobCAdminTests(client, d1, { enableAnalyticsRefreshTest: false, kv: kvAdapter, now: () => mockNowMs });
    expect((await kvAdapter.getSnapshot('models:public:v1')).expiration).toBe(sufficientExp);

    // 4. Expiration within Cloudflare 60s window during test execution -> cleanup MUST fail closed (never drop TTL or restore as permanent)
    const expWin = baseNowSec + 1000;
    await bundle.kv.put('models:public:v1', val0, { metadata: { src: 'win60' }, expiration: expWin });
    let clockMs = baseNowSec * 1000;
    const tracker60 = new CleanupTracker(client, d1, {
      jobName: 'd',
      kv: kvAdapter,
      now: () => clockMs,
    });
    tracker60.markStart();
    await tracker60.snapshotBaselineExternalState(['models:public:v1']);
    tracker60.markKvMutatedInTest('models:public:v1', 'invalidated');
    await tracker60.flushJournal('staging.verify.in_progress');
    await bundle.kv.delete('models:public:v1');

    // Advance simulated clock into Cloudflare's <=60s window (45s remaining)
    clockMs = (expWin - 45) * 1000;
    spy.puts.length = 0;
    await expect(tracker60.cleanupAll()).rejects.toThrow(/KV_RESTORE_FAILED.*60s minimum expiration window/);
    expect(spy.puts.length).toBe(0);
    expect(await bundle.kv.get('models:public:v1')).toBeNull();
    bundle.db.db.exec(`DELETE FROM audit_events WHERE resource_type = 'staging_verify_run';`);

    // 5. Natural expiration during test execution (elapsed past baseExpiration) -> fail closed, NEVER resurrect expired key as permanent!
    const expNat = baseNowSec + 1000;
    await bundle.kv.put('models:public:v1', val0, { metadata: { src: 'nat' }, expiration: expNat });
    let natClockMs = baseNowSec * 1000;
    const trackerNat = new CleanupTracker(client, d1, {
      runId: 'p1b_nat_exp',
      jobName: 'c',
      kv: kvAdapter,
      now: () => natClockMs,
    });
    trackerNat.markStart();
    await trackerNat.snapshotBaselineExternalState(['models:public:v1']);
    trackerNat.trackKvKey('models:public:v1');
    await trackerNat.flushJournal('staging.verify.in_progress');
    // Key naturally expires & disappears at expNat + 10s
    await bundle.kv.delete('models:public:v1');
    natClockMs = (expNat + 10) * 1000;

    await expect(trackerNat.cleanupAll()).rejects.toThrow(
      /KV_RESTORE_FAILED.*naturally expired.*refusing to restore expired key as permanent/,
    );
    expect(await bundle.kv.get('models:public:v1')).toBeNull();

    // Crash recovery after natural expiration also refuses permanent resurrection & leaves journal unrecovered
    await expect(
      recoverIncompleteRun(client, d1, {
        targetRunId: 'p1b_nat_exp',
        ownerAuthorized: true,
        preserveEvidence: () => {},
        kv: kvAdapter,
        now: () => natClockMs,
      }),
    ).rejects.toThrow(/KV_RESTORE_FAILED.*naturally expired/);
    expect(await bundle.kv.get('models:public:v1')).toBeNull();
    bundle.db.db.exec(`DELETE FROM audit_events WHERE id = 'aud_p1b_nat_exp';`);

    // 6. Job F KV parity distinction: expected natural expiration vs unexpected data loss
    const shaA = 'a'.repeat(64);
    const metaSha = 'b'.repeat(64);
    const allCleanUpstream = [
      { job: 'job_b', result: 'success' },
      { job: 'job_c', result: 'success' },
      { job: 'job_d', result: 'success' },
      { job: 'job_e', result: 'success' },
    ];
    expect(
      evaluateJobFKvParity({
        baselinePresent: 'true',
        baselineSha256: shaA,
        baselineMetadataSha256: metaSha,
        baselineExpirationRaw: String(expNat),
        postStatus: 200,
        postSha256: shaA,
        postMetadataSha256: metaSha,
        postExpiration: expNat,
        incompleteRunsCount: 0,
        upstreamJobResults: allCleanUpstream,
        nowSec: baseNowSec + 100,
      }),
    ).toMatchObject({ passed: true, outcome: 'PASS_RESTORED_OR_UNCHANGED' });

    // Restored with changed expiration or permanent null fails closed
    expect(
      evaluateJobFKvParity({
        baselinePresent: 'true',
        baselineSha256: shaA,
        baselineMetadataSha256: metaSha,
        baselineExpirationRaw: String(expNat),
        postStatus: 200,
        postSha256: shaA,
        postMetadataSha256: metaSha,
        postExpiration: null,
        incompleteRunsCount: 0,
        upstreamJobResults: allCleanUpstream,
      }),
    ).toMatchObject({ passed: false, outcome: 'KV_EXPIRATION_DRIFT' });

    // Permanent key (expiration=null) returning 404 is NEVER natural expiration -> UNEXPECTED_DATA_LOSS
    expect(
      evaluateJobFKvParity({
        baselinePresent: 'true',
        baselineSha256: shaA,
        baselineMetadataSha256: metaSha,
        baselineExpirationRaw: 'null',
        postStatus: 404,
        incompleteRunsCount: 0,
        upstreamJobResults: allCleanUpstream,
        nowSec: expNat + 100,
      }),
    ).toMatchObject({ passed: false, outcome: 'UNEXPECTED_DATA_LOSS' });

    // Missing BEFORE baselineExpiration elapsed -> UNEXPECTED_DATA_LOSS
    expect(
      evaluateJobFKvParity({
        baselinePresent: 'true',
        baselineSha256: shaA,
        baselineMetadataSha256: metaSha,
        baselineExpirationRaw: String(expNat),
        postStatus: 404,
        incompleteRunsCount: 0,
        upstreamJobResults: allCleanUpstream,
        nowSec: expNat - 1,
      }),
    ).toMatchObject({ passed: false, outcome: 'UNEXPECTED_DATA_LOSS' });

    // Missing after failed upstream job or incomplete run -> UNEXPECTED_DATA_LOSS
    expect(
      evaluateJobFKvParity({
        baselinePresent: 'true',
        baselineSha256: shaA,
        baselineMetadataSha256: metaSha,
        baselineExpirationRaw: String(expNat),
        postStatus: 404,
        incompleteRunsCount: 1,
        upstreamJobResults: allCleanUpstream,
        nowSec: expNat + 10,
      }),
    ).toMatchObject({ passed: false, outcome: 'UNEXPECTED_DATA_LOSS' });
    expect(
      evaluateJobFKvParity({
        baselinePresent: 'true',
        baselineSha256: shaA,
        baselineMetadataSha256: metaSha,
        baselineExpirationRaw: String(expNat),
        postStatus: 404,
        incompleteRunsCount: 0,
        upstreamJobResults: [
          { job: 'job_b', result: 'success' },
          { job: 'job_c', result: 'failure' },
          { job: 'job_d', result: 'skipped' },
          { job: 'job_e', result: 'skipped' },
        ],
        nowSec: expNat + 10,
      }),
    ).toMatchObject({ passed: false, outcome: 'UNEXPECTED_DATA_LOSS' });

    // Missing ONLY when all 4 independent conditions hold -> EXPECTED_NATURAL_EXPIRATION
    expect(
      evaluateJobFKvParity({
        baselinePresent: 'true',
        baselineSha256: shaA,
        baselineMetadataSha256: metaSha,
        baselineExpirationRaw: String(expNat),
        postStatus: 404,
        incompleteRunsCount: 0,
        upstreamJobResults: allCleanUpstream,
        nowSec: expNat,
      }),
    ).toMatchObject({ passed: true, outcome: 'EXPECTED_NATURAL_EXPIRATION' });

    // 7. Actual workflow static policy verification (Job A pagination, Job B pre-mutation kv-preflight, timeouts, Job F natural expiration parity)
    const fsMod = 'node:fs/promises';
    const fs = (await import(fsMod)) as { readFile(p: URL, enc: 'utf8'): Promise<string> };
    const wfYaml = await fs.readFile(new URL('../../.github/workflows/phase1b-staging-verify.yml', import.meta.url), 'utf8');
    expect(() => auditWorkflowSecurityPolicy(wfYaml)).not.toThrow();
    expect(() => auditWorkflowJobTimeouts(wfYaml)).not.toThrow();
    const jobA = extractJobBlock(wfYaml, 'job_a_read_only_preflight');
    const jobB = extractJobBlock(wfYaml, 'job_b_deploy_staging');
    const jobF = extractJobBlock(wfYaml, 'job_f_post_run_lockdown');
    expect(() => auditJobAKvBaselineCapture(jobA)).not.toThrow();
    expect(() => auditJobBKvPreflightGate(jobB)).not.toThrow();
    expect(() => auditJobFFailClosedParsingAndParity(jobF)).not.toThrow();
    expect(() => auditWorkflowJobTimeouts(wfYaml.replace('timeout-minutes: 10', '# timeout omitted'))).toThrow(
      /JOB_MISSING_TIMEOUT/,
    );
    expect(() =>
      auditJobBKvPreflightGate(jobB.replace('STAGING_HARNESS_JOB=kv-preflight', 'STAGING_HARNESS_JOB=noop')),
    ).toThrow(/JOB_B_MISSING_KV_EXPIRATION_PREFLIGHT/);
    expect(() => auditJobAKvBaselineCapture(jobA.replaceAll('paginationCompleted', 'ignoredFlag'))).toThrow(
      /JOB_A_MISSING_KV_BASELINE_CAPTURE/,
    );
    expect(() =>
      auditJobFFailClosedParsingAndParity(jobF.replaceAll('EXPECTED_NATURAL_EXPIRATION', 'OMIT_NAT_EXP')),
    ).toThrow(/JOB_F_MISSING_KV_TTL_PARITY_GUARD/);
  });

  it('Blocker 1 — Job B smoke polls /health (0 writes), tests /admin/v1/session, restores rate_limit_windows, and passes Job B -> Job C -> Job F parity', async () => {
    const bundle = await createTestEnv({ ENVIRONMENT: 'staging' });
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    const d1 = createSqliteD1Executor(bundle);
    const kv = createMemoryKvCleanupAdapter(bundle.kv);
    bundle.db.db.exec(`UPDATE settings SET value_json = '500' WHERE key = 'admin.default_rate_limit_per_min';`);

    // A. Starting with empty rate_limit_windows: Job B -> Job C -> Job F parity must stay 0
    expect(tableCount(bundle, 'rate_limit_windows')).toBe(0);
    const appTransport = createAppTransport(app, bundle);
    let requestIndex = 0;
    const requestedPaths: string[] = [];
    const trackingTransport: HttpTransport = {
      async request(url: string, init: RequestInit) {
        requestedPaths.push(`${init.method ?? 'GET'} ${new URL(url).pathname}`);
        requestIndex += 1;
        // Simulate first /health poll 503 during Worker propagation (0 D1 writes)
        if (new URL(url).pathname === '/health' && requestIndex === 1) {
          return {
            status: 503,
            headers: new Headers(),
            text: JSON.stringify({ status: 'degraded' }),
            json: { status: 'degraded' },
          };
        }
        return appTransport.request(url, init);
      },
    };

    const smokeRes = await runJobBPostDeploySmokeCheck({
      baseUrl: 'https://relaynest-staging.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      d1,
      transport: trackingTransport,
      pollIntervalMs: 0,
    });
    expect(smokeRes).toEqual({
      healthAttempts: 2,
      sessionAttempts: 1,
      environment: 'staging',
      authenticated: true,
      rateLimitCleaned: true,
    });
    expect(requestedPaths).toEqual([
      'GET /health',
      'GET /health',
      'GET /admin/v1/session',
    ]);
    expect(tableCount(bundle, 'rate_limit_windows')).toBe(0);

    // Chained Job C executes after Job B smoke and restores cleanly -> rate_limit_windows still 0
    const client = new PacedAdminClient({
      baseUrl: 'https://relaynest-staging.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      transport: appTransport,
      minIntervalMs: 0,
    });
    await runJobCAdminTests(client, d1, { enableAnalyticsRefreshTest: false, kv });
    expect(tableCount(bundle, 'rate_limit_windows')).toBe(0);

    // B. Pre-existing admin:global rate_limit_windows row MUST have exact count & updated_at preserved
    const fixedNowMs = 1_700_000_000_000;
    const minWin = Math.floor(fixedNowMs / 60_000) * 60_000;
    bundle.db.db.exec(`
      INSERT INTO rate_limit_windows (scope, window_start, expires_at, count, updated_at)
      VALUES ('admin:global', ${minWin}, ${minWin + 600_000}, 7, ${fixedNowMs - 5_000});
    `);
    const smokeWithPreexisting = await runJobBPostDeploySmokeCheck({
      baseUrl: 'https://relaynest-staging.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      d1,
      transport: appTransport,
      pollIntervalMs: 0,
      now: () => fixedNowMs,
    });
    expect(smokeWithPreexisting.rateLimitCleaned).toBe(true);
    const preserved = bundle.db.db
      .prepare(`SELECT count, updated_at FROM rate_limit_windows WHERE scope = 'admin:global' AND window_start = ${minWin};`)
      .get() as { count: number; updated_at: number };
    expect(preserved).toEqual({ count: 7, updated_at: fixedNowMs - 5_000 });

    // C. Failure after post-auth rate-limit write (non-staging env) still cleans up admin:global in finally
    const prodBundle = await createTestEnv({ ENVIRONMENT: 'production' });
    const prodApp = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    const prodD1 = createSqliteD1Executor(prodBundle);
    await expect(
      runJobBPostDeploySmokeCheck({
        baseUrl: 'https://relaynest-staging.example.workers.dev',
        adminToken: TEST_ADMIN_TOKEN,
        d1: prodD1,
        transport: createAppTransport(prodApp, prodBundle),
        pollIntervalMs: 0,
      }),
    ).rejects.toThrow(/JOB_B_SESSION_SMOKE_FAILED/);
    expect(tableCount(prodBundle, 'rate_limit_windows')).toBe(0);

    // D. Chained Job A -> Job B -> Job F parity check verifies rate_limit_windows == 0
    const baselineSnap = await snapshotAdminRateLimitWindows(d1);
    expect(baselineSnap.size).toBe(1);
    await restoreAdminRateLimitWindows(d1, baselineSnap, fixedNowMs);
  });

  it('Blocker 2 & 5 — OWNER_ADMIN_TOKEN_HASH validation ordering (Jobs B & F) and main <-> harness workflow sync guard', async () => {
    // 1. Job F fail-closed admin scramble gating truth table
    expect(
      shouldJobFScrambleAdminToken({
        jobBResult: 'failure',
        jobBAdminHashTouched: 'false',
        jobCResult: 'skipped',
        jobDResult: 'skipped',
        jobEResult: 'skipped',
      }),
    ).toMatchObject({ scramble: false });

    expect(
      shouldJobFScrambleAdminToken({
        jobBResult: 'cancelled',
        jobBAdminHashTouched: 'false',
        jobCResult: 'skipped',
        jobDResult: 'skipped',
        jobEResult: 'skipped',
      }),
    ).toMatchObject({ scramble: false });

    for (const exposedCase of [
      {
        jobBResult: 'failure',
        jobBAdminHashTouched: 'true',
        jobCResult: 'skipped',
        jobDResult: 'skipped',
        jobEResult: 'skipped',
      },
      {
        jobBResult: 'failure',
        jobBAdminHashTouched: '',
        jobCResult: 'skipped',
        jobDResult: 'skipped',
        jobEResult: 'skipped',
      },
      {
        jobBResult: 'success',
        jobBAdminHashTouched: 'true',
        jobCResult: 'success',
        jobDResult: 'skipped',
        jobEResult: 'skipped',
      },
      {
        jobBResult: 'success',
        jobBAdminHashTouched: 'false',
        jobCResult: 'skipped',
        jobDResult: 'skipped',
        jobEResult: 'skipped',
      },
    ]) {
      expect(shouldJobFScrambleAdminToken(exposedCase)).toMatchObject({ scramble: true });
    }

    // 2. Main <-> harness workflow blob sync helper
    const blobA = 'a'.repeat(40);
    const blobB = 'b'.repeat(40);
    expect(
      verifyMainHarnessWorkflowSync({
        executingWorkflowBlobSha: blobA,
        harnessWorkflowBlobSha: blobA,
        executingCommitSha: '1'.repeat(40),
        harnessCommitSha: '2'.repeat(40),
      }),
    ).toEqual({ synced: true, blobSha: blobA });

    expect(() =>
      verifyMainHarnessWorkflowSync({
        executingWorkflowBlobSha: blobA,
        harnessWorkflowBlobSha: blobB,
        executingCommitSha: '1'.repeat(40),
        harnessCommitSha: '2'.repeat(40),
      }),
    ).toThrow(/WORKFLOW_MAIN_HARNESS_DESYNC/);

    // 3. Static workflow audits reject regressions in actual phase1b-staging-verify.yml
    const fsMod = 'node:fs/promises';
    const fs = (await import(fsMod)) as { readFile(p: URL, enc: 'utf8'): Promise<string> };
    const wfYaml = await fs.readFile(new URL('../../.github/workflows/phase1b-staging-verify.yml', import.meta.url), 'utf8');
    const jobA = extractJobBlock(wfYaml, 'job_a_read_only_preflight');
    const jobB = extractJobBlock(wfYaml, 'job_b_deploy_staging');
    const jobF = extractJobBlock(wfYaml, 'job_f_post_run_lockdown');

    expect(() => auditJobAMainHarnessWorkflowSync(jobA)).not.toThrow();
    expect(() => auditJobBAdminTokenAndRateLimitSafety(jobB)).not.toThrow();
    expect(() => auditJobFAdminTokenOrdering(jobF)).not.toThrow();

    expect(() =>
      auditJobAMainHarnessWorkflowSync(jobA.replaceAll('WORKFLOW_MAIN_HARNESS_DESYNC', 'IGNORED')),
    ).toThrow(/JOB_A_MISSING_WORKFLOW_SYNC_GUARD/);

    expect(() =>
      auditJobBAdminTokenAndRateLimitSafety(
        jobB.replace('STAGING_HARNESS_JOB=job-b-smoke', 'echo skip smoke') + '\ncurl "${STAGING_URL}/admin/v1/session"\n',
      ),
    ).toThrow(/JOB_B_MISSING_RATE_LIMIT_SAFE_SMOKE|JOB_B_RAW_SESSION_CURL_VIOLATION/);

    expect(() =>
      auditJobBAdminTokenAndRateLimitSafety(
        jobB.replaceAll('PRELOCK_CREDENTIALS_COUNT', 'REMOVED_PRELOCK'),
      ),
    ).toThrow(/JOB_B_PRELOCK_KEYGATE_ORDER_VIOLATION/);

    expect(() =>
      auditJobBAdminTokenAndRateLimitSafety(
        jobB.replace('LIVE_CREDS_JSON=', 'REMOVED_POSTLOCK='),
      ),
    ).toThrow(/JOB_B_POSTLOCK_RECHECK_MISSING/);

    expect(() =>
      auditJobFAdminTokenOrdering(jobF.replaceAll('UPSTREAM_JOB_B_ADMIN_HASH_TOUCHED', 'REMOVED_GATE')),
    ).toThrow(/JOB_F_MISSING_ADMIN_HASH_TOUCHED_GATE/);
  });

  it('Blocker 3 — Job D snapshotTodayBudget() restores absent and pre-existing d1_write_budget_daily across pass, abort, and Job G crash recovery when guard is enabled', async () => {
    const fixedNowMs = Date.UTC(2026, 11, 13, 10, 0, 0);
    const todayUtc = new Date(fixedNowMs).toISOString().slice(0, 10);

    // Case A: d1_write_guard_enabled=true & empty d1_write_budget_daily -> restores back to 0 rows
    const bundleA = await createTestEnv({ ENVIRONMENT: 'staging' });
    const appA = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    const d1A = createSqliteD1Executor(bundleA);
    const kvA = createMemoryKvCleanupAdapter(bundleA.kv);
    const clientA = new PacedAdminClient({
      baseUrl: 'https://relaynest-staging.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      transport: createAppTransport(appA, bundleA),
      minIntervalMs: 0,
    });
    bundleA.db.db.exec(`
      UPDATE settings SET value_json = 'true' WHERE key = 'security.d1_write_guard_enabled';
      UPDATE settings SET value_json = '500' WHERE key = 'admin.default_rate_limit_per_min';
    `);
    installStagingMockResponses(mockFetch);

    await runJobDProviderTests(clientA, d1A, {
      mockBaseUrl: 'https://mock.relaynest.test',
      kv: kvA,
      now: () => fixedNowMs,
      sleepFn: async () => {},
    });
    expect(tableCount(bundleA, 'd1_write_budget_daily')).toBe(0);
    expect(tableCount(bundleA, 'd1_write_reservations')).toBe(0);

    // Case B: d1_write_guard_enabled=true & pre-existing todayUtc row -> restores exact pre-existing values after pass AND mid-run abort
    const bundleB = await createTestEnv({ ENVIRONMENT: 'staging' });
    const appB = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
    const d1B = createSqliteD1Executor(bundleB);
    const kvB = createMemoryKvCleanupAdapter(bundleB.kv);
    const clientB = new PacedAdminClient({
      baseUrl: 'https://relaynest-staging.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      transport: createAppTransport(appB, bundleB),
      minIntervalMs: 0,
    });
    bundleB.db.db.exec(`
      UPDATE settings SET value_json = 'true' WHERE key = 'security.d1_write_guard_enabled';
      UPDATE settings SET value_json = '500' WHERE key = 'admin.default_rate_limit_per_min';
      INSERT INTO d1_write_budget_daily (utc_date, reserved_writes, observed_writes, estimated_writes, highest_stage_alert, updated_at)
      VALUES ('${todayUtc}', 0, 14, 14, 0, ${fixedNowMs - 10_000});
    `);

    await runJobDProviderTests(clientB, d1B, {
      mockBaseUrl: 'https://mock.relaynest.test',
      kv: kvB,
      now: () => fixedNowMs,
      sleepFn: async () => {},
    });
    const rowAfterPass = bundleB.db.db
      .prepare(`SELECT utc_date, reserved_writes, observed_writes, estimated_writes, highest_stage_alert, updated_at FROM d1_write_budget_daily WHERE utc_date = '${todayUtc}';`)
      .get() as Record<string, unknown>;
    expect(rowAfterPass).toEqual({
      utc_date: todayUtc,
      reserved_writes: 0,
      observed_writes: 14,
      estimated_writes: 14,
      highest_stage_alert: 0,
      updated_at: fixedNowMs - 10_000,
    });
    expect(tableCount(bundleB, 'd1_write_reservations')).toBe(0);

    // Abort mid-SSE stream (throws on /s/sse after fallback gateway calls already mutated d1_write_budget_daily)
    mockFetch.setDefault((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/s/sse')) return jsonResponse({ error: 'sse failed' }, 500);
      if (url.includes('nonexistent-p1b-probe.invalid')) return Promise.reject(new TypeError('DNS fail'));
      if (url.includes('/s/401')) return jsonResponse({ error: { message: 'Invalid' } }, 401);
      if (url.includes('/s/403-json')) return jsonResponse({ error: { message: 'Forbidden' } }, 403);
      if (url.includes('/s/403-waf')) return new Response('<html>WAF</html>', { status: 403 });
      if (url.includes('/s/429')) return jsonResponse({ error: { message: 'RL' } }, 429, { 'retry-after': '45' });
      if (url.includes('/s/503')) return jsonResponse({ error: { message: '503' } }, 503);
      if (url.includes('/s/timeout')) return Promise.reject(new DOMException('Aborted', 'AbortError'));
      if (url.includes('/s/ok') && typeof init?.body === 'string' && !init.body.includes('"stream":true')) {
        return jsonResponse({
          id: 'chat-ok',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        });
      }
      return jsonResponse({ error: 'unexpected' }, 500);
    });
    await expect(
      runJobDProviderTests(clientB, d1B, {
        mockBaseUrl: 'https://mock.relaynest.test',
        kv: kvB,
        now: () => fixedNowMs,
        sleepFn: async () => {},
      }),
    ).rejects.toThrow(/Mock SSE failed/i);
    const rowAfterAbort = bundleB.db.db
      .prepare(`SELECT utc_date, reserved_writes, observed_writes, estimated_writes, highest_stage_alert, updated_at FROM d1_write_budget_daily WHERE utc_date = '${todayUtc}';`)
      .get() as Record<string, unknown>;
    expect(rowAfterAbort).toEqual(rowAfterPass);
    expect(tableCount(bundleB, 'd1_write_reservations')).toBe(0);

    // Case C: Flushed Job D manifest records shouldRestoreTodayBudget & recovers via Job G recoverIncompleteRun
    const crashTracker = new CleanupTracker(clientB, d1B, {
      runId: 'p1b_jobd_budget_crash',
      jobName: 'd',
      kv: kvB,
      now: () => fixedNowMs,
    });
    crashTracker.markStart();
    await crashTracker.snapshotBaselineExternalState(['models:public:v1']);
    await crashTracker.snapshotTodayBudget(todayUtc);
    await crashTracker.flushJournal('staging.verify.in_progress');
    expect(crashTracker.toManifest().shouldRestoreTodayBudget).toBe(true);
    expect(crashTracker.toManifest().todayBudgetDate).toBe(todayUtc);
    expect(crashTracker.toManifest().todayBudgetSnapshot?.observed_writes).toBe(14);
    bundleB.db.db.exec(`UPDATE d1_write_budget_daily SET observed_writes = 99, estimated_writes = 99 WHERE utc_date = '${todayUtc}';`);
    await recoverIncompleteRun(clientB, d1B, {
      targetRunId: 'p1b_jobd_budget_crash',
      ownerAuthorized: true,
      kv: kvB,
      now: () => fixedNowMs,
      preserveEvidence: () => {},
    });
    const rowAfterRecovery = bundleB.db.db
      .prepare(`SELECT utc_date, reserved_writes, observed_writes, estimated_writes, highest_stage_alert, updated_at FROM d1_write_budget_daily WHERE utc_date = '${todayUtc}';`)
      .get() as Record<string, unknown>;
    expect(rowAfterRecovery).toEqual(rowAfterPass);
    bundleB.db.db.exec(`DELETE FROM audit_events WHERE id = 'aud_p1b_jobd_budget_crash';`);
  });

  it('Blocker 4 — PacedAdminClient never retries non-idempotent POST on timeout/network errors, retries POST on HTTP 429, and retries idempotent GET/PATCH/DELETE on timeout', async () => {
    const sleepCalls: number[] = [];
    const logs: string[] = [];
    const sleepFn = async (ms: number) => {
      sleepCalls.push(ms);
    };

    // 1. POST (case-insensitive 'post' & 'POST') on TimeoutError / AbortError / TypeError -> MUST fail after 1 call
    for (const methodName of ['POST', 'post']) {
      let calls = 0;
      const client = new PacedAdminClient({
        baseUrl: 'https://relaynest-staging.example.workers.dev',
        adminToken: TEST_ADMIN_TOKEN,
        minIntervalMs: 0,
        maxRetries: 3,
        baseBackoffMs: 25,
        sleepFn,
        logFn: (m) => logs.push(m),
        transport: {
          async request() {
            calls += 1;
            throw new DOMException(`Timed out Bearer ${TEST_ADMIN_TOKEN}`, 'AbortError');
          },
        },
      });
      await expect(client.admin(methodName, '/admin/v1/providers', { name: 'x' })).rejects.toThrow(
        /ADMIN_REQUEST_FAILED: POST \/admin\/v1\/providers aborted without retry/,
      );
      expect(calls).toBe(1);
    }

    // 2. POST on HTTP 429 STILL retries (rate-limit middleware runs BEFORE handler) & succeeds on attempt 2
    let post429Calls = 0;
    const clientPost429 = new PacedAdminClient({
      baseUrl: 'https://relaynest-staging.example.workers.dev',
      adminToken: TEST_ADMIN_TOKEN,
      minIntervalMs: 0,
      maxRetries: 2,
      baseBackoffMs: 25,
      sleepFn,
      randomFn: () => 0,
      transport: {
        async request() {
          post429Calls += 1;
          if (post429Calls === 1) {
            return {
              status: 429,
              headers: new Headers({ 'retry-after': '1' }),
              text: '{}',
              json: {},
            };
          }
          return {
            status: 201,
            headers: new Headers(),
            text: JSON.stringify({ data: { id: 'prv_1' } }),
            json: { data: { id: 'prv_1' } },
          };
        },
      },
    });
    const post429Res = await clientPost429.admin('POST', '/admin/v1/providers', { name: 'y' });
    expect(post429Res.status).toBe(201);
    expect(post429Calls).toBe(2);

    // 3. Idempotent methods (GET, PATCH, DELETE) STILL retry transient TimeoutError & succeed on attempt 2
    for (const idempMethod of ['GET', 'PATCH', 'DELETE'] as const) {
      let attemptCount = 0;
      const clientIdemp = new PacedAdminClient({
        baseUrl: 'https://relaynest-staging.example.workers.dev',
        adminToken: TEST_ADMIN_TOKEN,
        minIntervalMs: 0,
        maxRetries: 2,
        baseBackoffMs: 15,
        sleepFn,
        randomFn: () => 0,
        logFn: (m) => logs.push(m),
        transport: {
          async request() {
            attemptCount += 1;
            if (attemptCount === 1) {
              throw new DOMException('Transient socket timeout', 'TimeoutError');
            }
            return {
              status: 200,
              headers: new Headers(),
              text: JSON.stringify({ data: { ok: true } }),
              json: { data: { ok: true } },
            };
          },
        },
      });
      const okRes = await clientIdemp.admin(idempMethod, '/admin/v1/settings');
      expect(okRes.status).toBe(200);
      expect(attemptCount).toBe(2);
    }

    expect(logs.join('\n')).not.toContain(TEST_ADMIN_TOKEN);
  });
});
