# RelayNest — Phase 1B Completion Report

**Date:** 2026-12-11
**Repository:** `HAVENORA1/RelayNest` (local clone: `/data/user/0/ai.antigem/files/home/projects/relaynest-backend`)
**Base Commit (`main`):** `857a37aa4b87e1cd3464d48f61ca617ebcfd3fca`
**Feature Branch:** `fix/phase-1b-backend-correctness` (local only; **not pushed and not merged**)
**Authorization Scope:** Phase 1B Targeted Backend Correctness Fixes & Additive Admin API Readiness

---

## 1. Files Changed

### Modified Backend Source Files (23)
1. `backend/src/adapters/adapter.interface.ts` — Added `AdapterTestOutcome` union and optional structured classification fields (`supported`, `outcome`, `providerStatus`, `providerCode`, `retryAfterSeconds`, `credentialInvalid`) to `AdapterTestResult`.
2. `backend/src/adapters/normalize.ts` — Added shared `mapClassifiedErrorToTestOutcome`, `classifyTestConnectionException`, and `executeHttpConnectionTest` helpers to deduplicate probe HTTP execution and error/timeout classification across adapters.
3. `backend/src/adapters/generic-http.adapter.ts` — Updated `GenericHttpAdapter.testConnection` to return `{ ok: false, supported: false, outcome: 'unsupported', latencyMs: 0, ... }`.
4. `backend/src/adapters/openai-compatible.adapter.ts` — Switched `testConnection` to `executeHttpConnectionTest`.
5. `backend/src/adapters/openrouter.adapter.ts` — Switched `testConnection` to `executeHttpConnectionTest` while preserving `/key` quota snapshot parsing.
6. `backend/src/adapters/gemini.adapter.ts` — Switched `testConnection` to `executeHttpConnectionTest`.
7. `backend/src/container.ts` — Passed `routingRepo` into `CredentialService` so `429` credential test cooldown honors active `routing_policies.cooldown_seconds`.
8. `backend/src/middleware/validation.middleware.ts` — Added `PaginationCursor`, composite `<createdAt>:<id>` cursor parsing with legacy numeric fallback in `parsePaginationQuery`, and shared `buildCompositeCursorClause` + `sliceCompositeCursorPage` helpers.
9. `backend/src/repositories/audit.repository.ts` — Updated `AuditRepository.list` to use composite `(created_at, id)` predicate via `buildCompositeCursorClause`.
10. `backend/src/services/audit.service.ts` — Added `AuditService.listPage(limit, cursor)` using `limit + 1` lookahead and `sliceCompositeCursorPage`.
11. `backend/src/routes/admin/audit.routes.ts` — Switched `GET /admin/v1/audit` to `services.audit.listPage(limit, cursor)`, preserving `{ data: { items, next_cursor } }`.
12. `backend/src/repositories/keys.repository.ts` — Added `KeysRepository.update(id, patch)` for in-place `label`, `enabled`, and `rate_limit_per_min` updates.
13. `backend/src/schemas/admin.schema.ts` — Added strict `KeyUpdateSchema` requiring at least one of `label`, `enabled`, or `rate_limit_per_min`.
14. `backend/src/services/gateway-key.service.ts` — Added `GatewayKeyService.update(id, input)` with revoked-key re-enable guard (`409 conflict`) and `key.update` audit logging.
15. `backend/src/routes/admin/keys.routes.ts` — Added `PATCH /admin/v1/keys/:id`.
16. `backend/src/repositories/providers.repository.ts` — Added `ProvidersRepository.resetHealthManual(id, now)`.
17. `backend/src/services/provider.service.ts` — Added `last_failure_at` to `ProviderDto`/`toProviderDto`, guarded `generic_http`/unsupported tests against health/circuit/alert mutations in `testConnection`, and added `ProviderService.resetHealth(id)`.
18. `backend/src/routes/admin/providers.routes.ts` — Added `POST /admin/v1/providers/:id/reset-health`.
19. `backend/src/services/credential.service.ts` — Guarded `generic_http`/unsupported credential tests non-mutatingly and classified `401`/`403`, `429`, `503`/5xx, timeout, network error, redirect, and other errors via `applyTestHealthOutcome` without marking credentials `invalid` on transient failures.
20. `backend/src/repositories/usage.repository.ts` — Fixed `?since=` filtering in `summarizeUsage()` for `day`, `provider`, and `credential`; updated `listUsageEvents()` to use `buildCompositeCursorClause`; added `listGatewayRequests()`.
21. `backend/src/services/usage.service.ts` — Updated `listEvents()` to use `limit + 1` lookahead and composite `next_cursor`; added `listRequests()`.
22. `backend/src/routes/admin/usage.routes.ts` — Extracted `parseOptionalSinceMs()` and added `GET /admin/v1/requests`.
23. `backend/src/services/hosting-metrics.service.ts` — Exposed `worker_subrequests_daily` in `HostingMetricsService.getHostingReport()`.

### New Test & Report Files (2)
1. `backend/tests/phase1b-correctness.test.ts` — Regression suite covering all Phase 1B fixes and additive admin endpoints (5 comprehensive integration/regression tests).
2. `PHASE_1B_COMPLETION_REPORT.md` — This completion report.

### Explicitly Untouched Scope Verification
- `backend/migrations/`: **Unchanged** (`0001_init.sql`, `0002_seed_defaults.sql`, `0003_circuit_window.sql`, `0004_d1_write_budget.sql` only; no `0005_accounts.sql` created or applied).
- `docs/00-master-spec.md`: **Unchanged** (`sha256sum`: `cd563628a2f70467258a357a45fc02c19390159953bb8a6558793975471ef1ef`).
- Account Architecture: `accountsSchemaActive` guard flags untouched; no Account Architecture changes made.
- Flutter Android source (`mobile/` in `HAVENORA1/Tikala` workspace `/projects/relaynest/mobile`): **Unchanged**.
- Staging/Production Cloudflare resources: **Untouched**; no deploy, push, or merge executed.

---

## 2. Root Causes & Fix Descriptions

### Task 1 — Usage Summary `?since=` Filtering
- **Root Cause:** `UsageRepository.summarizeUsage(groupBy, sinceMs)` previously applied `WHERE created_at >= ?` only on `groupBy === 'model'` (`usage_events`), while ignoring `sinceMs` completely in the `groupBy === 'day'` and `groupBy === 'provider' | 'credential'` SQL queries against `usage_daily`.
- **Fix:** Consolidated the three `usage_daily` summary queries into one parameterized query builder keyed by allowed grouping column (`date`, `provider_id`, `credential_id`) and applied `WHERE date >= ?` using `utcDateString(sinceMs)` when `sinceMs !== undefined`, preserving `{ group_by, source, coverage, items }`.

### Task 2 — Provider Test Health Safety (`generic_http`)
- **Root Cause:** `GenericHttpAdapter.testConnection()` returned `{ ok: false, latencyMs: 0, ... }`, causing `ProviderService.testConnection()` to treat it as an upstream connectivity failure: setting `providers.health_status = 'degraded'`, incrementing `consecutive_failures`, setting `last_error_code = 'test_failed'`, updating `last_health_check_at`, and raising a `provider_unavailable` alert.
- **Fix:** Marked `GenericHttpAdapter.testConnection()` with `supported: false, outcome: 'unsupported'`. In both `ProviderService.testConnection()` and `CredentialService.testCredential()`, `generic_http` / unsupported results short-circuit cleanly with `{ ok: false, supported: false, outcome: 'unsupported', latency_ms: 0, message }` without decrypting credentials, performing upstream `fetch` calls, mutating provider/credential health or circuit state, or creating alerts.

### Task 3 — Credential Test Classification
- **Root Cause:** Adapters dropped structured error classification inside `testConnection()`, returning only `{ ok: false, latencyMs, messageSafe }`, and `fetch()` exceptions fell into a generic catch block. `CredentialService.testCredential()` then marked any `!result.ok` outcome as `health_status = 'invalid'` (`last_error_code = 'test_failed'`) and raised a critical `credential_invalid` alert—including transient `503`s, `429`s, network timeouts, and unsupported `generic_http` tests.
- **Fix:** Added structured classification (`auth_failed`, `rate_limited`, `upstream_unavailable`, `timeout`, `network_error`, `redirect`, `error`, `unsupported`, `ok`) via shared `executeHttpConnectionTest` and `classifyTestConnectionException` helpers. Updated `CredentialService.applyTestHealthOutcome()` so:
  - `401`/`403` (`auth_failed` / `credentialInvalid`): marks `health_status = 'invalid'` and raises deduped critical `credential_invalid` alert.
  - `429` (`rate_limited`): sets `health_status = 'cooldown'` with `Retry-After` or active policy exponential backoff cooldown and raises warning `provider_rate_limited` alert (preserving `'invalid'` if already invalid).
  - `503`/5xx (`upstream_unavailable`), `TimeoutError`/`AbortError`/504/408 (`timeout`), `network_error`, `redirect`, `error`: sets `'degraded'` (never `'invalid'`, preserving `'invalid'` only if already `'invalid'`) with specific `last_error_code` (`provider_timeout`, `network_error`, `unexpected_redirect`, `http_<status>`, or provider code), keeping eligible credentials routable and creating zero false `credential_invalid` alerts.
  - `generic_http` (`unsupported`): completely non-mutating.

### Task 4 — Composite `(created_at, id)` Pagination Correctness
- **Root Cause:** `UsageRepository.listUsageEvents()` and `AuditRepository.list()` filtered with strict `WHERE created_at < ?` and encoded `next_cursor` as `String(last.created_at)` whenever `rows.length === limit`. Multiple events created within the same millisecond boundary were skipped on page transitions, and exact-multiple total counts caused a trailing empty page.
- **Fix:** Updated `parsePaginationQuery()` to accept composite `<createdAt>:<id>` cursors (plus backward-compatible numeric timestamp cursors) and reject malformed cursors with `422 validation_failed`. Updated `UsageRepository.listUsageEvents()` and `AuditRepository.list()` to apply `WHERE (created_at < ? OR (created_at = ? AND id < ?))` via `buildCompositeCursorClause()`, and updated `UsageService.listEvents()` and `AuditService.listPage()` to fetch `limit + 1` rows and slice via `sliceCompositeCursorPage()` so same-millisecond ties neither skip nor duplicate rows and exact-end pages emit `next_cursor: null`.

### Task 5 — Additive Admin API Readiness
- **`GET /admin/v1/requests`:** Implemented paginated listing over `gateway_requests` (`UsageRepository.listGatewayRequests()`, `UsageService.listRequests()`, `usage.routes.ts`) using composite `(created_at, id)` keyset pagination (`limit`, `cursor`) and validated optional filters (`status`, `client_id`, `model`, `since`).
- **`PATCH /admin/v1/keys/:id`:** Added `KeyUpdateSchema`, `KeysRepository.update()`, `GatewayKeyService.update()`, and `PATCH /keys/:id` allowing in-place edits of `label`, `enabled`, and `rate_limit_per_min` without rotating secrets, returning `409 conflict` if attempting to re-enable a permanently revoked key (`revoked_at !== null`) and recording `key.update` in `audit_events`.
- **`POST /admin/v1/providers/:id/reset-health`:** Added `ProvidersRepository.resetHealthManual()`, `ProviderService.resetHealth()`, and `POST /providers/:id/reset-health` to reset `health_status` to `'unknown'`, clear `consecutive_failures = 0`, `circuit_open_until = NULL`, `last_error_code = NULL`, and `last_failure_at = NULL`, and record `provider.reset_health` in `audit_events`.
- **Provider `last_failure_at`:** Exposed `last_failure_at: row.last_failure_at ?? null` on `ProviderDto` and `toProviderDto()`.
- **Hosting `worker_subrequests_daily`:** Added `readCloudflareMetricEnvelope('worker_subrequests_daily', 'subrequests', now, cfStaleAfterMs)` in `HostingMetricsService.getHostingReport()` and included `worker_subrequests_daily` in the report payload.

---

## 3. Regression Test & CI Command Results

### Executed After Final Edits
| Check | Command | Exit Code | Result |
|---|---|---|---|
| TypeScript check | `cd backend && pnpm typecheck` (`tsc -p tsconfig.json --noEmit && tsc -p tsconfig.test.json --noEmit`) | `0` | **PASS** (0 errors) |
| Node / SQLite Vitest suite | `cd backend && pnpm test` (`vitest run`) | `0` | **PASS** (**10 files, 53/53 tests passed**) |
| Workerd Vitest suite | `cd backend && pnpm test:workers` (`vitest run -c vitest.workers.config.ts`) | `1` | **NOT EXECUTED — blocked on host** (`Error: Unsupported platform: android arm64 LE` from `workerd@1.20260310.1`) |
| Wrangler dry-run deploy | `cd backend && pnpm exec wrangler deploy --dry-run --outdir dist` | `1` | **NOT EXECUTED — blocked on host** (`Error: Unsupported platform: android arm64 LE` from `workerd@1.20261207.1`) |

### Per-File Vitest Breakdown (`pnpm test` — 53/53 Passed)
- `tests/phase1b-correctness.test.ts` — **5 passed** (Tasks 1, 2, 3, 4, and 5 end-to-end)
- `tests/d1-write-budget-guard.test.ts` — **12 passed**
- `tests/phase22-hardening.test.ts` — **7 passed**
- `tests/routing-fallback.test.ts` — **6 passed**
- `tests/adapters.test.ts` — **6 passed**
- `tests/rate-limit-and-budget.test.ts` — **5 passed**
- `tests/crypto-security.test.ts` — **5 passed**
- `tests/phase23-regression.test.ts` — **4 passed**
- `tests/migrations.test.ts` — **2 passed**
- `tests/admin-crud.test.ts` — **1 passed**

---

## 4. API Compatibility Analysis (Flutter Stages 0–4)

Verified directly against `/projects/relaynest/mobile/lib/`:
- **`/admin/v1/session` & `/admin/v1/dashboard`:** Response envelopes preserved unchanged (`gateway_base_url`, `providers`, `keys`, `usage_today`, `recent_requests`, `hosting`, `alerts`). Additions (`providers[].last_failure_at`, `hosting.worker_subrequests_daily`) are strictly additive fields ignored cleanly by `ProviderSummary.tryParse` and `HostingSummary.tryParse` in `dashboard_data.dart`.
- **`POST /admin/v1/providers/:id/test` & `POST /admin/v1/credentials/:id/test`:** Preserve required keys `ok`, `latency_ms`, `message`, optional `credential_id` (provider test), and `credential` (credential test) expected by `ProviderConnectionTestData.tryParse` and `CredentialConnectionTestData.tryParse` in `provider_credential.dart`. New `supported`, `outcome`, `provider_status`, and `retry_after_seconds` fields are strictly additive.
- **`GET /admin/v1/providers` & `/admin/v1/providers/:id`:** Preserve all existing `ProviderDto` fields with additive `last_failure_at: number | null`.
- **`GET /admin/v1/usage/summary`, `/admin/v1/usage/events`, `/admin/v1/audit`, `/admin/v1/keys`:** Preserve `{ data: { group_by, source, coverage, items } }` and `{ data: { items, next_cursor } }`; composite `next_cursor` remains a `string | null` and numeric timestamp `?cursor=` remains accepted.
- **New endpoints (`GET /admin/v1/requests`, `PATCH /admin/v1/keys/:id`, `POST /admin/v1/providers/:id/reset-health`):** Purely additive routes under `/admin/v1`, protected by pre-auth IP rate limit -> `rna_` admin auth -> post-auth D1 rate limit middleware.

---

## 5. Remaining Risks & Environment Limitations

1. **Linux `workerd` CI Pending:** `pnpm test:workers` and `wrangler deploy --dry-run` could not execute on this Android ARM64 Termux host because `workerd` lacks an `android-arm64` native binary. These two checks must run in the `HAVENORA1/RelayNest` Linux (`ubuntu-latest`) GitHub Actions workflow after owner approval to push `fix/phase-1b-backend-correctness`.
2. **`usage_daily` UTC Day Granularity for `?since=`:** Because `usage_daily` aggregates metrics by UTC calendar date (`YYYY-MM-DD`) rather than per-attempt millisecond timestamps, `?since=<ms>` filters `group_by=day|provider|credential` inclusively from `utcDateString(sinceMs)` onward, whereas `group_by=model` filters `usage_events` by exact `created_at >= sinceMs`.
3. **Unindexed Tie-Breaker Sort on Keyset Queries:** Composite `(created_at < ? OR (created_at = ? AND id < ?))` works accurately within D1's existing `0001_init.sql` indexes without adding a migration (per Phase 1B restriction), though large multi-thousand-row tie bursts within the same millisecond scan same-millisecond rows under `created_at = ?`.

---

## 6. Exact Git Diff (`857a37aa4b87e1cd3464d48f61ca617ebcfd3fca` vs `fix/phase-1b-backend-correctness`)

````diff
diff --git a/backend/src/adapters/adapter.interface.ts b/backend/src/adapters/adapter.interface.ts
index 8aed4b5..98e93db 100644
--- a/backend/src/adapters/adapter.interface.ts
+++ b/backend/src/adapters/adapter.interface.ts
@@ -81,8 +81,25 @@ export interface ExtractedQuotaSnapshot {
   source: 'provider_header' | 'provider_api';
 }

+export type AdapterTestOutcome =
+  | 'ok'
+  | 'unsupported'
+  | 'auth_failed'
+  | 'rate_limited'
+  | 'upstream_unavailable'
+  | 'timeout'
+  | 'network_error'
+  | 'redirect'
+  | 'error';
+
 export interface AdapterTestResult {
   ok: boolean;
+  supported?: boolean;
+  outcome?: AdapterTestOutcome;
+  providerStatus?: number;
+  providerCode?: string;
+  retryAfterSeconds?: number;
+  credentialInvalid?: boolean;
   latencyMs: number;
   messageSafe: string;
   quotaSnapshots?: ExtractedQuotaSnapshot[];
diff --git a/backend/src/adapters/gemini.adapter.ts b/backend/src/adapters/gemini.adapter.ts
index 03b929d..9791c90 100644
--- a/backend/src/adapters/gemini.adapter.ts
+++ b/backend/src/adapters/gemini.adapter.ts
@@ -14,6 +14,7 @@ import type {
 import {
   buildAuthHeaders,
   classifyStandardHttpError,
+  executeHttpConnectionTest,
   extractJsonErrorCode,
   joinProviderUrl,
   safeErrorMessage,
@@ -237,29 +238,21 @@ export class GeminiAdapter implements ProviderAdapter {
   }

   async testConnection(ctx: AdapterExecutionContext, signal?: AbortSignal): Promise<AdapterTestResult> {
-    const start = Date.now();
-    const url = joinProviderUrl(ctx.provider.baseUrl, '/models');
-    const headers = buildAuthHeaders(ctx);
-    delete headers['content-type'];
-
-    const res = await fetch(url, {
-      method: 'GET',
-      headers,
-      redirect: 'manual',
-      signal: signal ?? AbortSignal.timeout(ctx.provider.timeoutMs),
+    return executeHttpConnectionTest({
+      ctx,
+      path: '/models',
+      redirectMessage: 'Gemini returned an unexpected redirect.',
+      signal,
+      classifyError: (status, headers, text) => this.classifyError(ctx, status, headers, text),
+      onSuccess: (res, _text, latencyMs) => ({
+        ok: true,
+        supported: true,
+        outcome: 'ok',
+        providerStatus: res.status,
+        latencyMs,
+        messageSafe: `Connected to Gemini (${res.status})`,
+      }),
     });
-
-    const latencyMs = Date.now() - start;
-    if (res.status >= 300 && res.status < 400) {
-      return { ok: false, latencyMs, messageSafe: 'Gemini returned an unexpected redirect.' };
-    }
-    const text = await res.text();
-    if (!res.ok) {
-      const classified = this.classifyError(ctx, res.status, res.headers, text);
-      return { ok: false, latencyMs, messageSafe: classified.messageSafe };
-    }
-
-    return { ok: true, latencyMs, messageSafe: `Connected to Gemini (${res.status})` };
   }

   async listRemoteModels(ctx: AdapterExecutionContext, signal?: AbortSignal): Promise<RemoteModel[]> {
diff --git a/backend/src/adapters/generic-http.adapter.ts b/backend/src/adapters/generic-http.adapter.ts
index 44f6d16..4dc27c7 100644
--- a/backend/src/adapters/generic-http.adapter.ts
+++ b/backend/src/adapters/generic-http.adapter.ts
@@ -221,6 +221,8 @@ export class GenericHttpAdapter implements ProviderAdapter {
   async testConnection(ctx: AdapterExecutionContext): Promise<AdapterTestResult> {
     return {
       ok: false,
+      supported: false,
+      outcome: 'unsupported',
       latencyMs: 0,
       messageSafe: `Generic HTTP provider "${ctx.provider.name}" has no standardized test endpoint; test a configured model mapping instead.`,
     };
diff --git a/backend/src/adapters/normalize.ts b/backend/src/adapters/normalize.ts
index 3da17b6..02dc66a 100644
--- a/backend/src/adapters/normalize.ts
+++ b/backend/src/adapters/normalize.ts
@@ -1,4 +1,9 @@
-import type { AdapterExecutionContext, NormalizedProviderError } from './adapter.interface';
+import type {
+  AdapterExecutionContext,
+  AdapterTestOutcome,
+  AdapterTestResult,
+  NormalizedProviderError,
+} from './adapter.interface';
 import { redactString } from '../utils/redact';
 import { parseRetryAfterSeconds } from '../utils/time';

@@ -102,3 +107,115 @@ export function classifyStandardHttpError(
     retryable: false,
   };
 }
+
+export function mapClassifiedErrorToTestOutcome(err: NormalizedProviderError): AdapterTestOutcome {
+  if (err.credentialInvalid || err.providerStatus === 401 || err.providerStatus === 403) {
+    return 'auth_failed';
+  }
+  if (
+    err.providerStatus === 429 ||
+    err.providerCode === 'rate_limited' ||
+    err.providerCode === 'RESOURCE_EXHAUSTED'
+  ) {
+    return 'rate_limited';
+  }
+  if (
+    err.providerStatus === 504 ||
+    err.providerStatus === 408 ||
+    err.providerCode === 'DEADLINE_EXCEEDED'
+  ) {
+    return 'timeout';
+  }
+  if (
+    (err.providerStatus !== undefined && err.providerStatus >= 500) ||
+    err.providerCode === 'UNAVAILABLE'
+  ) {
+    return 'upstream_unavailable';
+  }
+  return 'error';
+}
+
+export function classifyTestConnectionException(err: unknown, latencyMs: number): AdapterTestResult {
+  const errName = err instanceof Error ? err.name : '';
+  const errMsg = err instanceof Error ? err.message : '';
+  const isTimeout =
+    errName === 'TimeoutError' ||
+    errName === 'AbortError' ||
+    /\b(timed?\s*out|aborted due to timeout)\b/i.test(errMsg);
+
+  if (isTimeout) {
+    return {
+      ok: false,
+      supported: true,
+      outcome: 'timeout',
+      latencyMs,
+      messageSafe: 'Connection test timed out waiting for upstream provider.',
+    };
+  }
+
+  return {
+    ok: false,
+    supported: true,
+    outcome: 'network_error',
+    latencyMs,
+    messageSafe: errMsg
+      ? safeErrorMessage(errMsg, 'Network error while contacting upstream provider.')
+      : 'Network error while contacting upstream provider.',
+  };
+}
+
+export async function executeHttpConnectionTest(params: {
+  ctx: AdapterExecutionContext;
+  path: string;
+  redirectMessage: string;
+  signal?: AbortSignal;
+  classifyError: (status: number, headers: Headers, bodyText: string) => NormalizedProviderError;
+  onSuccess: (res: Response, bodyText: string, latencyMs: number) => AdapterTestResult;
+}): Promise<AdapterTestResult> {
+  const start = Date.now();
+  const url = joinProviderUrl(params.ctx.provider.baseUrl, params.path);
+  const headers = buildAuthHeaders(params.ctx);
+  delete headers['content-type'];
+
+  let res: Response;
+  try {
+    res = await fetch(url, {
+      method: 'GET',
+      headers,
+      redirect: 'manual',
+      signal: params.signal ?? AbortSignal.timeout(params.ctx.provider.timeoutMs),
+    });
+  } catch (err) {
+    return classifyTestConnectionException(err, Date.now() - start);
+  }
+
+  const latencyMs = Date.now() - start;
+  if (res.status >= 300 && res.status < 400) {
+    return {
+      ok: false,
+      supported: true,
+      outcome: 'redirect',
+      providerStatus: res.status,
+      latencyMs,
+      messageSafe: params.redirectMessage,
+    };
+  }
+
+  const text = await res.text();
+  if (!res.ok) {
+    const classified = params.classifyError(res.status, res.headers, text);
+    return {
+      ok: false,
+      supported: true,
+      outcome: mapClassifiedErrorToTestOutcome(classified),
+      providerStatus: classified.providerStatus ?? res.status,
+      providerCode: classified.providerCode,
+      retryAfterSeconds: classified.retryAfterSeconds,
+      credentialInvalid: classified.credentialInvalid,
+      latencyMs,
+      messageSafe: classified.messageSafe,
+    };
+  }
+
+  return params.onSuccess(res, text, latencyMs);
+}
diff --git a/backend/src/adapters/openai-compatible.adapter.ts b/backend/src/adapters/openai-compatible.adapter.ts
index cad9504..261d67f 100644
--- a/backend/src/adapters/openai-compatible.adapter.ts
+++ b/backend/src/adapters/openai-compatible.adapter.ts
@@ -12,7 +12,13 @@ import type {
   StreamTranslationHooks,
   UsageReport,
 } from './adapter.interface';
-import { buildAuthHeaders, classifyStandardHttpError, joinProviderUrl, safeErrorMessage } from './normalize';
+import {
+  buildAuthHeaders,
+  classifyStandardHttpError,
+  executeHttpConnectionTest,
+  joinProviderUrl,
+  safeErrorMessage,
+} from './normalize';
 import { createOpenAISseTranslator } from './streaming';

 const MAX_PROVIDER_BODY_BYTES = 4 * 1024 * 1024;
@@ -138,34 +144,25 @@ export class OpenAICompatibleAdapter implements ProviderAdapter {
   }

   async testConnection(ctx: AdapterExecutionContext, signal?: AbortSignal): Promise<AdapterTestResult> {
-    const start = Date.now();
-    const url = joinProviderUrl(ctx.provider.baseUrl, '/models');
-    const headers = buildAuthHeaders(ctx);
-    delete headers['content-type'];
-
-    const res = await fetch(url, {
-      method: 'GET',
-      headers,
-      redirect: 'manual',
-      signal: signal ?? AbortSignal.timeout(ctx.provider.timeoutMs),
+    return executeHttpConnectionTest({
+      ctx,
+      path: '/models',
+      redirectMessage: 'Provider returned an unexpected redirect.',
+      signal,
+      classifyError: (status, headers, text) => this.classifyError(ctx, status, headers, text),
+      onSuccess: (res, _text, latencyMs) => {
+        const quotaSnapshots = this.extractQuotaSnapshots(res.headers);
+        return {
+          ok: true,
+          supported: true,
+          outcome: 'ok',
+          providerStatus: res.status,
+          latencyMs,
+          messageSafe: `Connected (${res.status})`,
+          quotaSnapshots: quotaSnapshots.length > 0 ? quotaSnapshots : undefined,
+        };
+      },
     });
-
-    const latencyMs = Date.now() - start;
-    if (res.status >= 300 && res.status < 400) {
-      return { ok: false, latencyMs, messageSafe: 'Provider returned an unexpected redirect.' };
-    }
-    const text = await res.text();
-    if (!res.ok) {
-      const classified = this.classifyError(ctx, res.status, res.headers, text);
-      return { ok: false, latencyMs, messageSafe: classified.messageSafe };
-    }
-    const quotaSnapshots = this.extractQuotaSnapshots(res.headers);
-    return {
-      ok: true,
-      latencyMs,
-      messageSafe: `Connected (${res.status})`,
-      quotaSnapshots: quotaSnapshots.length > 0 ? quotaSnapshots : undefined,
-    };
   }

   async listRemoteModels(ctx: AdapterExecutionContext, signal?: AbortSignal): Promise<RemoteModel[]> {
diff --git a/backend/src/adapters/openrouter.adapter.ts b/backend/src/adapters/openrouter.adapter.ts
index afbecdb..3e45be6 100644
--- a/backend/src/adapters/openrouter.adapter.ts
+++ b/backend/src/adapters/openrouter.adapter.ts
@@ -4,7 +4,7 @@ import type {
   ExtractedQuotaSnapshot,
 } from './adapter.interface';
 import { OpenAICompatibleAdapter } from './openai-compatible.adapter';
-import { buildAuthHeaders, joinProviderUrl } from './normalize';
+import { buildAuthHeaders, executeHttpConnectionTest, joinProviderUrl } from './normalize';

 export class OpenRouterAdapter extends OpenAICompatibleAdapter {
   override readonly providerKey = 'openrouter';
@@ -32,56 +32,46 @@ export class OpenRouterAdapter extends OpenAICompatibleAdapter {
   }

   override async testConnection(ctx: AdapterExecutionContext, signal?: AbortSignal): Promise<AdapterTestResult> {
-    const start = Date.now();
-    const url = joinProviderUrl(ctx.provider.baseUrl, '/key');
-    const headers = buildAuthHeaders(ctx);
-    delete headers['content-type'];
-
-    const res = await fetch(url, {
-      method: 'GET',
-      headers,
-      redirect: 'manual',
-      signal: signal ?? AbortSignal.timeout(ctx.provider.timeoutMs),
-    });
-
-    const latencyMs = Date.now() - start;
-    if (res.status >= 300 && res.status < 400) {
-      return { ok: false, latencyMs, messageSafe: 'OpenRouter returned an unexpected redirect.' };
-    }
-    const text = await res.text();
-    if (!res.ok) {
-      const classified = this.classifyError(ctx, res.status, res.headers, text);
-      return { ok: false, latencyMs, messageSafe: classified.messageSafe };
-    }
-
-    const quotaSnapshots: ExtractedQuotaSnapshot[] = [...this.extractQuotaSnapshots(res.headers)];
-    try {
-      const parsed = JSON.parse(text) as { data?: Record<string, unknown> };
-      const data = parsed.data;
-      if (data && typeof data === 'object') {
-        const limitVal = typeof data.limit === 'number' ? data.limit : null;
-        const remainingVal = typeof data.limit_remaining === 'number' ? data.limit_remaining : null;
-        if (limitVal !== null || remainingVal !== null) {
-          quotaSnapshots.push({
-            metric: 'requests',
-            period: 'unknown',
-            limitValue: limitVal,
-            remainingValue: remainingVal,
-            resetAt: null,
-            source: 'provider_api',
-          });
+    return executeHttpConnectionTest({
+      ctx,
+      path: '/key',
+      redirectMessage: 'OpenRouter returned an unexpected redirect.',
+      signal,
+      classifyError: (status, headers, text) => this.classifyError(ctx, status, headers, text),
+      onSuccess: (res, text, latencyMs) => {
+        const quotaSnapshots: ExtractedQuotaSnapshot[] = [...this.extractQuotaSnapshots(res.headers)];
+        try {
+          const parsed = JSON.parse(text) as { data?: Record<string, unknown> };
+          const data = parsed.data;
+          if (data && typeof data === 'object') {
+            const limitVal = typeof data.limit === 'number' ? data.limit : null;
+            const remainingVal = typeof data.limit_remaining === 'number' ? data.limit_remaining : null;
+            if (limitVal !== null || remainingVal !== null) {
+              quotaSnapshots.push({
+                metric: 'requests',
+                period: 'unknown',
+                limitValue: limitVal,
+                remainingValue: remainingVal,
+                resetAt: null,
+                source: 'provider_api',
+              });
+            }
+          }
+        } catch {
+          // Non-JSON /key response still confirms connectivity if 2xx
         }
-      }
-    } catch {
-      // Non-JSON /key response still confirms connectivity if 2xx
-    }

-    return {
-      ok: true,
-      latencyMs,
-      messageSafe: `Connected to OpenRouter (${res.status})`,
-      quotaSnapshots: quotaSnapshots.length > 0 ? quotaSnapshots : undefined,
-    };
+        return {
+          ok: true,
+          supported: true,
+          outcome: 'ok',
+          providerStatus: res.status,
+          latencyMs,
+          messageSafe: `Connected to OpenRouter (${res.status})`,
+          quotaSnapshots: quotaSnapshots.length > 0 ? quotaSnapshots : undefined,
+        };
+      },
+    });
   }

   protected override inferCostHint(item: Record<string, unknown>): 'free' | 'paid' | 'unknown' {
diff --git a/backend/src/container.ts b/backend/src/container.ts
index dc7b6b4..29e59a4 100644
--- a/backend/src/container.ts
+++ b/backend/src/container.ts
@@ -152,6 +152,7 @@ export function createContainer(
     quotas,
     settings,
     env,
+    routingRepo,
   );
   const groups = new FallbackGroupService(groupsRepo, modelsRepo, audit, env);
   const models = new ModelService(
diff --git a/backend/src/middleware/validation.middleware.ts b/backend/src/middleware/validation.middleware.ts
index a2d91ae..281668c 100644
--- a/backend/src/middleware/validation.middleware.ts
+++ b/backend/src/middleware/validation.middleware.ts
@@ -108,7 +108,82 @@ export async function readBoundedJsonBody(request: Request, maxBytes: number): P
   }
 }

-export function parsePaginationQuery(url: string): { limit: number; cursor?: number } {
+export interface PaginationCursor {
+  createdAt: number;
+  id?: string;
+}
+
+export function normalizeCursorInput(
+  cursor?: PaginationCursor | number,
+): PaginationCursor | undefined {
+  if (cursor === undefined) return undefined;
+  return typeof cursor === 'number' ? { createdAt: cursor } : cursor;
+}
+
+export function buildCompositeCursorClause(
+  cursor?: PaginationCursor | number,
+): { sql: string | null; params: unknown[] } {
+  const normalized = normalizeCursorInput(cursor);
+  if (!normalized) return { sql: null, params: [] };
+  if (normalized.id !== undefined) {
+    return {
+      sql: '(created_at < ? OR (created_at = ? AND id < ?))',
+      params: [normalized.createdAt, normalized.createdAt, normalized.id],
+    };
+  }
+  return {
+    sql: 'created_at < ?',
+    params: [normalized.createdAt],
+  };
+}
+
+export function sliceCompositeCursorPage<T extends { created_at: number; id: string }>(
+  rowsPlusOne: T[],
+  limit: number,
+): { items: T[]; next_cursor: string | null } {
+  const hasMore = rowsPlusOne.length > limit;
+  const items = hasMore ? rowsPlusOne.slice(0, limit) : rowsPlusOne;
+  const last = items[items.length - 1];
+  return {
+    items,
+    next_cursor: hasMore && last ? `${last.created_at}:${last.id}` : null,
+  };
+}
+
+function parseCursorValue(rawCursor: string): PaginationCursor {
+  const sepIdx = rawCursor.indexOf(':');
+  if (sepIdx === -1) {
+    const n = Number(rawCursor);
+    if (!Number.isFinite(n) || n < 0) {
+      throw new RelayNestError({
+        httpStatus: 422,
+        code: 'validation_failed',
+        message: 'Query parameter "cursor" must be a valid pagination cursor.',
+        type: 'invalid_request_error',
+        retryable: false,
+        param: 'cursor',
+      });
+    }
+    return { createdAt: n };
+  }
+
+  const tsRaw = rawCursor.slice(0, sepIdx);
+  const id = rawCursor.slice(sepIdx + 1);
+  const ts = tsRaw.trim() === '' ? Number.NaN : Number(tsRaw);
+  if (!Number.isFinite(ts) || ts < 0 || id.length === 0 || id.length > 256) {
+    throw new RelayNestError({
+      httpStatus: 422,
+      code: 'validation_failed',
+      message: 'Query parameter "cursor" must be a valid composite pagination cursor.',
+      type: 'invalid_request_error',
+      retryable: false,
+      param: 'cursor',
+    });
+  }
+  return { createdAt: ts, id };
+}
+
+export function parsePaginationQuery(url: string): { limit: number; cursor?: PaginationCursor } {
   const parsed = new URL(url);
   const rawLimit = parsed.searchParams.get('limit');
   let limit = 50;
@@ -128,21 +203,8 @@ export function parsePaginationQuery(url: string): { limit: number; cursor?: num
   }

   const rawCursor = parsed.searchParams.get('cursor');
-  let cursor: number | undefined;
-  if (rawCursor !== null && rawCursor !== '') {
-    const n = Number(rawCursor);
-    if (!Number.isFinite(n) || n < 0) {
-      throw new RelayNestError({
-        httpStatus: 422,
-        code: 'validation_failed',
-        message: 'Query parameter "cursor" must be a valid timestamp cursor.',
-        type: 'invalid_request_error',
-        retryable: false,
-        param: 'cursor',
-      });
-    }
-    cursor = n;
-  }
+  const cursor =
+    rawCursor !== null && rawCursor !== '' ? parseCursorValue(rawCursor) : undefined;

   return { limit, cursor };
 }
diff --git a/backend/src/repositories/audit.repository.ts b/backend/src/repositories/audit.repository.ts
index 128eb7e..b322ef2 100644
--- a/backend/src/repositories/audit.repository.ts
+++ b/backend/src/repositories/audit.repository.ts
@@ -1,3 +1,8 @@
+import {
+  buildCompositeCursorClause,
+  type PaginationCursor,
+} from '../middleware/validation.middleware';
+
 export interface AuditEventRow {
   id: string;
   actor: string;
@@ -30,16 +35,17 @@ export class AuditRepository {
       .run();
   }

-  async list(limit = 50, cursorCreatedAt?: number): Promise<AuditEventRow[]> {
-    if (cursorCreatedAt !== undefined) {
+  async list(limit = 50, cursor?: PaginationCursor | number): Promise<AuditEventRow[]> {
+    const cursorClause = buildCompositeCursorClause(cursor);
+    if (cursorClause.sql) {
       const res = await this.db
         .prepare(
           `SELECT * FROM audit_events
-           WHERE created_at < ?
+           WHERE ${cursorClause.sql}
            ORDER BY created_at DESC, id DESC
            LIMIT ?`,
         )
-        .bind(cursorCreatedAt, limit)
+        .bind(...cursorClause.params, limit)
         .all<AuditEventRow>();
       return res.results;
     }
diff --git a/backend/src/repositories/keys.repository.ts b/backend/src/repositories/keys.repository.ts
index 9dfea30..4ef47d6 100644
--- a/backend/src/repositories/keys.repository.ts
+++ b/backend/src/repositories/keys.repository.ts
@@ -75,6 +75,29 @@ export class KeysRepository {
     return (res.meta.changes ?? 0) > 0;
   }

+  async update(
+    id: string,
+    patch: { label?: string; enabled?: number; rate_limit_per_min?: number | null },
+  ): Promise<void> {
+    const existing = await this.findById(id);
+    if (!existing) return;
+    await this.db
+      .prepare(
+        `UPDATE gateway_clients SET
+          label = ?, enabled = ?, rate_limit_per_min = ?
+         WHERE id = ?`,
+      )
+      .bind(
+        patch.label ?? existing.label,
+        patch.enabled ?? existing.enabled,
+        patch.rate_limit_per_min === undefined
+          ? existing.rate_limit_per_min
+          : patch.rate_limit_per_min,
+        id,
+      )
+      .run();
+  }
+
   async rotateAtomic(oldId: string, revokedAt: number, replacement: GatewayClientRow): Promise<void> {
     await this.db.batch([
       this.db
diff --git a/backend/src/repositories/providers.repository.ts b/backend/src/repositories/providers.repository.ts
index 178fc81..f5d3762 100644
--- a/backend/src/repositories/providers.repository.ts
+++ b/backend/src/repositories/providers.repository.ts
@@ -214,6 +214,22 @@ export class ProvidersRepository {
       .run();
   }

+  async resetHealthManual(id: string, now: number): Promise<void> {
+    await this.db
+      .prepare(
+        `UPDATE providers SET
+          health_status = 'unknown',
+          consecutive_failures = 0,
+          circuit_open_until = NULL,
+          last_error_code = NULL,
+          last_failure_at = NULL,
+          updated_at = ?
+        WHERE id = ?`,
+      )
+      .bind(now, id)
+      .run();
+  }
+
   async updateHealth(
     id: string,
     patch: {
diff --git a/backend/src/repositories/usage.repository.ts b/backend/src/repositories/usage.repository.ts
index a901295..1e418e2 100644
--- a/backend/src/repositories/usage.repository.ts
+++ b/backend/src/repositories/usage.repository.ts
@@ -1,4 +1,9 @@
 import type { MetricStatus } from '../types';
+import {
+  buildCompositeCursorClause,
+  type PaginationCursor,
+} from '../middleware/validation.middleware';
+import { utcDateString } from '../utils/time';

 export interface GatewayRequestRow {
   id: string;
@@ -282,16 +287,65 @@ export class UsageRepository {
     return res.results as never;
   }

-  async listUsageEvents(limit: number, cursorCreatedAt?: number): Promise<UsageEventRow[]> {
-    if (cursorCreatedAt !== undefined) {
+  async listGatewayRequests(params: {
+    limit: number;
+    cursor?: PaginationCursor | number;
+    status?: GatewayRequestRow['status'];
+    clientId?: string;
+    model?: string;
+    sinceMs?: number;
+  }): Promise<GatewayRequestRow[]> {
+    const conditions: string[] = [];
+    const bindParams: unknown[] = [];
+
+    const cursorClause = buildCompositeCursorClause(params.cursor);
+    if (cursorClause.sql) {
+      conditions.push(cursorClause.sql);
+      bindParams.push(...cursorClause.params);
+    }
+    if (params.status) {
+      conditions.push('status = ?');
+      bindParams.push(params.status);
+    }
+    if (params.clientId) {
+      conditions.push('client_id = ?');
+      bindParams.push(params.clientId);
+    }
+    if (params.model) {
+      conditions.push('(model_resolved = ? OR model_requested = ?)');
+      bindParams.push(params.model, params.model);
+    }
+    if (params.sinceMs !== undefined) {
+      conditions.push('created_at >= ?');
+      bindParams.push(params.sinceMs);
+    }
+
+    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
+    const res = await this.db
+      .prepare(
+        `SELECT id, client_id, model_requested, model_resolved, status,
+                http_status, attempts, error_code, duration_ms, created_at
+         FROM gateway_requests
+         ${whereClause}
+         ORDER BY created_at DESC, id DESC
+         LIMIT ?`,
+      )
+      .bind(...bindParams, params.limit)
+      .all<GatewayRequestRow>();
+    return res.results;
+  }
+
+  async listUsageEvents(limit: number, cursor?: PaginationCursor | number): Promise<UsageEventRow[]> {
+    const cursorClause = buildCompositeCursorClause(cursor);
+    if (cursorClause.sql) {
       const res = await this.db
         .prepare(
           `SELECT * FROM usage_events
-           WHERE created_at < ?
+           WHERE ${cursorClause.sql}
            ORDER BY created_at DESC, id DESC
            LIMIT ?`,
         )
-        .bind(cursorCreatedAt, limit)
+        .bind(...cursorClause.params, limit)
         .all<UsageEventRow>();
       return res.results;
     }
@@ -306,48 +360,30 @@ export class UsageRepository {
     groupBy: 'provider' | 'model' | 'credential' | 'day',
     sinceMs?: number,
   ): Promise<Array<Record<string, unknown>>> {
-    if (groupBy === 'day') {
-      const res = await this.db
-        .prepare(
-          `SELECT date,
-                  SUM(attempts_count) AS attempts_count,
-                  SUM(success_count) AS success_count,
-                  SUM(failure_count) AS failure_count,
-                  SUM(provider_rate_limit_count) AS provider_rate_limit_count,
-                  SUM(provider_input_tokens) AS provider_input_tokens,
-                  SUM(provider_output_tokens) AS provider_output_tokens,
-                  SUM(provider_total_tokens) AS provider_total_tokens,
-                  SUM(estimated_input_tokens) AS estimated_input_tokens,
-                  SUM(estimated_output_tokens) AS estimated_output_tokens,
-                  SUM(estimated_total_tokens) AS estimated_total_tokens
-           FROM usage_daily
-           GROUP BY date
-           ORDER BY date DESC`,
-        )
-        .all();
-      return res.results;
-    }
-
-    if (groupBy === 'provider' || groupBy === 'credential') {
-      const col = groupBy === 'provider' ? 'provider_id' : 'credential_id';
-      const res = await this.db
-        .prepare(
-          `SELECT ${col},
-                  SUM(attempts_count) AS attempts_count,
-                  SUM(success_count) AS success_count,
-                  SUM(failure_count) AS failure_count,
-                  SUM(provider_rate_limit_count) AS provider_rate_limit_count,
-                  SUM(provider_input_tokens) AS provider_input_tokens,
-                  SUM(provider_output_tokens) AS provider_output_tokens,
-                  SUM(provider_total_tokens) AS provider_total_tokens,
-                  SUM(estimated_input_tokens) AS estimated_input_tokens,
-                  SUM(estimated_output_tokens) AS estimated_output_tokens,
-                  SUM(estimated_total_tokens) AS estimated_total_tokens
-           FROM usage_daily
-           GROUP BY ${col}
-           ORDER BY attempts_count DESC`,
-        )
-        .all();
+    if (groupBy === 'day' || groupBy === 'provider' || groupBy === 'credential') {
+      const col =
+        groupBy === 'day' ? 'date' : groupBy === 'provider' ? 'provider_id' : 'credential_id';
+      const sinceDate = sinceMs !== undefined ? utcDateString(sinceMs) : undefined;
+      const whereClause = sinceDate !== undefined ? 'WHERE date >= ?' : '';
+      const orderBy = groupBy === 'day' ? 'date DESC' : `attempts_count DESC, ${col} ASC`;
+      const stmt = this.db.prepare(
+        `SELECT ${col},
+                SUM(attempts_count) AS attempts_count,
+                SUM(success_count) AS success_count,
+                SUM(failure_count) AS failure_count,
+                SUM(provider_rate_limit_count) AS provider_rate_limit_count,
+                SUM(provider_input_tokens) AS provider_input_tokens,
+                SUM(provider_output_tokens) AS provider_output_tokens,
+                SUM(provider_total_tokens) AS provider_total_tokens,
+                SUM(estimated_input_tokens) AS estimated_input_tokens,
+                SUM(estimated_output_tokens) AS estimated_output_tokens,
+                SUM(estimated_total_tokens) AS estimated_total_tokens
+         FROM usage_daily
+         ${whereClause}
+         GROUP BY ${col}
+         ORDER BY ${orderBy}`,
+      );
+      const res = sinceDate !== undefined ? await stmt.bind(sinceDate).all() : await stmt.all();
       return res.results;
     }

diff --git a/backend/src/routes/admin/audit.routes.ts b/backend/src/routes/admin/audit.routes.ts
index d6e0aa0..0f9ad88 100644
--- a/backend/src/routes/admin/audit.routes.ts
+++ b/backend/src/routes/admin/audit.routes.ts
@@ -12,8 +12,8 @@ export function createAdminAuditRoutes(): Hono<{
   router.get('/audit', async (c) => {
     const { services } = createContainer(c.env);
     const { limit, cursor } = parsePaginationQuery(c.req.url);
-    const rows = await services.audit.list(limit, cursor);
-    const items = rows.map((row) => {
+    const page = await services.audit.listPage(limit, cursor);
+    const items = page.items.map((row) => {
       let safeMetadata: Record<string, unknown> = {};
       try {
         safeMetadata = JSON.parse(row.safe_metadata_json) as Record<string, unknown>;
@@ -30,9 +30,7 @@ export function createAdminAuditRoutes(): Hono<{
         created_at: row.created_at,
       };
     });
-    const nextCursor =
-      rows.length === limit ? String(rows[rows.length - 1]!.created_at) : null;
-    return c.json({ data: { items, next_cursor: nextCursor } }, 200);
+    return c.json({ data: { items, next_cursor: page.next_cursor } }, 200);
   });

   return router;
diff --git a/backend/src/routes/admin/keys.routes.ts b/backend/src/routes/admin/keys.routes.ts
index 65e2ca5..5195eeb 100644
--- a/backend/src/routes/admin/keys.routes.ts
+++ b/backend/src/routes/admin/keys.routes.ts
@@ -2,7 +2,7 @@ import { Hono } from 'hono';
 import type { AppVariables, Env } from '../../types';
 import { createContainer } from '../../container';
 import { readBoundedJsonBody } from '../../middleware/validation.middleware';
-import { KeyCreateSchema, parseStrictBody } from '../../schemas/admin.schema';
+import { KeyCreateSchema, KeyUpdateSchema, parseStrictBody } from '../../schemas/admin.schema';

 export function createAdminKeysRoutes(): Hono<{
   Bindings: Env;
@@ -25,6 +25,15 @@ export function createAdminKeysRoutes(): Hono<{
     return c.json({ data: created }, 201);
   });

+  router.patch('/keys/:id', async (c) => {
+    const { services } = createContainer(c.env);
+    const limit = await services.settings.getNumber('admin.body_limit_bytes', 262_144);
+    const raw = await readBoundedJsonBody(c.req.raw, limit);
+    const input = parseStrictBody(KeyUpdateSchema, raw);
+    const updated = await services.keys.update(c.req.param('id'), input);
+    return c.json({ data: updated }, 200);
+  });
+
   router.post('/keys/:id/revoke', async (c) => {
     const { services } = createContainer(c.env);
     const revoked = await services.keys.revoke(c.req.param('id'));
diff --git a/backend/src/routes/admin/providers.routes.ts b/backend/src/routes/admin/providers.routes.ts
index 59f5678..998694a 100644
--- a/backend/src/routes/admin/providers.routes.ts
+++ b/backend/src/routes/admin/providers.routes.ts
@@ -60,6 +60,12 @@ export function createAdminProvidersRoutes(): Hono<{
     return c.json({ data: result }, 200);
   });

+  router.post('/providers/:id/reset-health', async (c) => {
+    const { services } = createContainer(c.env);
+    const updated = await services.providers.resetHealth(c.req.param('id'));
+    return c.json({ data: updated }, 200);
+  });
+
   router.get('/providers/:id/remote-models', async (c) => {
     const { services } = createContainer(c.env);
     const result = await services.providers.listRemoteModels(
diff --git a/backend/src/routes/admin/usage.routes.ts b/backend/src/routes/admin/usage.routes.ts
index d92646a..07dbffd 100644
--- a/backend/src/routes/admin/usage.routes.ts
+++ b/backend/src/routes/admin/usage.routes.ts
@@ -2,9 +2,33 @@ import { Hono } from 'hono';
 import type { AppVariables, Env } from '../../types';
 import { createContainer } from '../../container';
 import { parsePaginationQuery } from '../../middleware/validation.middleware';
+import type { GatewayRequestRow } from '../../repositories/usage.repository';
 import { RelayNestError } from '../../utils/errors';

 const VALID_GROUP_BY = new Set(['provider', 'model', 'credential', 'day']);
+const VALID_REQUEST_STATUSES = new Set<GatewayRequestRow['status']>([
+  'success',
+  'client_error',
+  'provider_error',
+  'no_provider',
+  'service_error',
+]);
+
+function parseOptionalSinceMs(sinceRaw: string | undefined): number | undefined {
+  if (sinceRaw === undefined || sinceRaw === '') return undefined;
+  const parsed = Number(sinceRaw);
+  if (!Number.isFinite(parsed) || parsed < 0) {
+    throw new RelayNestError({
+      httpStatus: 422,
+      code: 'validation_failed',
+      message: 'since must be a non-negative Unix timestamp in milliseconds.',
+      type: 'invalid_request_error',
+      retryable: false,
+      param: 'since',
+    });
+  }
+  return parsed;
+}

 export function createAdminUsageRoutes(): Hono<{
   Bindings: Env;
@@ -26,22 +50,7 @@ export function createAdminUsageRoutes(): Hono<{
       });
     }

-    const sinceRaw = c.req.query('since');
-    let sinceMs: number | undefined;
-    if (sinceRaw !== undefined && sinceRaw !== '') {
-      const parsed = Number(sinceRaw);
-      if (!Number.isFinite(parsed) || parsed < 0) {
-        throw new RelayNestError({
-          httpStatus: 422,
-          code: 'validation_failed',
-          message: 'since must be a non-negative Unix timestamp in milliseconds.',
-          type: 'invalid_request_error',
-          retryable: false,
-          param: 'since',
-        });
-      }
-      sinceMs = parsed;
-    }
+    const sinceMs = parseOptionalSinceMs(c.req.query('since'));

     const summary = await services.usage.summarize(
       groupByRaw as 'provider' | 'model' | 'credential' | 'day',
@@ -57,5 +66,40 @@ export function createAdminUsageRoutes(): Hono<{
     return c.json({ data: result }, 200);
   });

+  router.get('/requests', async (c) => {
+    const { services } = createContainer(c.env);
+    const { limit, cursor } = parsePaginationQuery(c.req.url);
+    const statusRaw = c.req.query('status');
+    let status: GatewayRequestRow['status'] | undefined;
+    if (statusRaw !== undefined && statusRaw !== '') {
+      if (!VALID_REQUEST_STATUSES.has(statusRaw as GatewayRequestRow['status'])) {
+        throw new RelayNestError({
+          httpStatus: 422,
+          code: 'validation_failed',
+          message:
+            'status must be one of: success, client_error, provider_error, no_provider, service_error.',
+          type: 'invalid_request_error',
+          retryable: false,
+          param: 'status',
+        });
+      }
+      status = statusRaw as GatewayRequestRow['status'];
+    }
+
+    const clientId = c.req.query('client_id')?.trim() || undefined;
+    const model = c.req.query('model')?.trim() || undefined;
+    const sinceMs = parseOptionalSinceMs(c.req.query('since'));
+
+    const result = await services.usage.listRequests({
+      limit,
+      cursor,
+      status,
+      clientId,
+      model,
+      sinceMs,
+    });
+    return c.json({ data: result }, 200);
+  });
+
   return router;
 }
diff --git a/backend/src/schemas/admin.schema.ts b/backend/src/schemas/admin.schema.ts
index 83262c9..428e7cf 100644
--- a/backend/src/schemas/admin.schema.ts
+++ b/backend/src/schemas/admin.schema.ts
@@ -228,6 +228,24 @@ export const KeyCreateSchema = z
   })
   .strict();

+export const KeyUpdateSchema = z
+  .object({
+    label: z.string().trim().min(1).max(80).optional(),
+    enabled: z.boolean().optional(),
+    rate_limit_per_min: z.number().int().min(1).max(1000).nullable().optional(),
+  })
+  .strict()
+  .refine(
+    (val) =>
+      val.label !== undefined ||
+      val.enabled !== undefined ||
+      val.rate_limit_per_min !== undefined,
+    {
+      message:
+        'At least one updatable field (label, enabled, rate_limit_per_min) must be provided.',
+    },
+  );
+
 export const RoutingUpdateSchema = z
   .object({
     selection_strategy: SelectionStrategySchema.optional(),
diff --git a/backend/src/services/audit.service.ts b/backend/src/services/audit.service.ts
index 1da48c5..c85ce86 100644
--- a/backend/src/services/audit.service.ts
+++ b/backend/src/services/audit.service.ts
@@ -1,4 +1,8 @@
 import { AuditRepository, type AuditEventRow } from '../repositories/audit.repository';
+import {
+  sliceCompositeCursorPage,
+  type PaginationCursor,
+} from '../middleware/validation.middleware';
 import { redactValue, safeLog } from '../utils/redact';
 import { nowMs } from '../utils/time';

@@ -33,7 +37,15 @@ export class AuditService {
     }
   }

-  async list(limit = 50, cursorCreatedAt?: number): Promise<AuditEventRow[]> {
-    return this.auditRepo.list(limit, cursorCreatedAt);
+  async list(limit = 50, cursor?: PaginationCursor | number): Promise<AuditEventRow[]> {
+    return this.auditRepo.list(limit, cursor);
+  }
+
+  async listPage(
+    limit = 50,
+    cursor?: PaginationCursor | number,
+  ): Promise<{ items: AuditEventRow[]; next_cursor: string | null }> {
+    const rows = await this.auditRepo.list(limit + 1, cursor);
+    return sliceCompositeCursorPage(rows, limit);
   }
 }
diff --git a/backend/src/services/credential.service.ts b/backend/src/services/credential.service.ts
index fe59a32..944c572 100644
--- a/backend/src/services/credential.service.ts
+++ b/backend/src/services/credential.service.ts
@@ -1,15 +1,20 @@
 import type { Env, HealthStatus } from '../types';
 import { CredentialsRepository, type CredentialRow } from '../repositories/credentials.repository';
 import { ProvidersRepository } from '../repositories/providers.repository';
+import { RoutingRepository } from '../repositories/routing.repository';
 import { EncryptionService } from './encryption.service';
 import { AuditService } from './audit.service';
 import { AlertsService } from './alerts.service';
 import { QuotaService } from './quota.service';
 import { SettingsService } from './settings.service';
+import type { AdapterTestOutcome, AdapterTestResult } from '../adapters/adapter.interface';
 import { resolveAdapter } from '../adapters';
+import { classifyTestConnectionException } from '../adapters/normalize';
 import { RelayNestError } from '../utils/errors';
 import { validateProviderUrl } from '../utils/ssrf';
-import { nowMs } from '../utils/time';
+import { clampCooldownSeconds, nowMs } from '../utils/time';
+
+const MAX_BACKOFF_SECONDS = 86_400;

 export interface MaskedCredentialDto {
   id: string;
@@ -57,6 +62,7 @@ export class CredentialService {
     private readonly quotaService: QuotaService,
     private readonly settingsService: SettingsService,
     private readonly env: Env,
+    private readonly routingRepo?: RoutingRepository,
   ) {}

   async listByProvider(providerId: string): Promise<MaskedCredentialDto[]> {
@@ -173,8 +179,12 @@ export class CredentialService {

   async testCredential(id: string, requestId: string): Promise<{
     ok: boolean;
+    supported: boolean;
+    outcome: AdapterTestOutcome;
     latency_ms: number;
     message: string;
+    provider_status?: number;
+    retry_after_seconds?: number;
     credential: MaskedCredentialDto;
   }> {
     const cred = await this.credentialsRepo.findById(id);
@@ -201,12 +211,37 @@ export class CredentialService {
     const hostAllowlist = await this.settingsService.getStringArray('security.provider_host_allowlist');
     validateProviderUrl(provider.base_url, { environment: this.env.ENVIRONMENT, hostAllowlist });

+    const adapter = resolveAdapter(provider.adapter_type, provider.base_url, provider.name);
+    if (provider.adapter_type === 'generic_http') {
+      const unsupported = await adapter.testConnection({
+        provider: {
+          id: provider.id,
+          name: provider.name,
+          baseUrl: provider.base_url,
+          authType: provider.auth_type,
+          authHeaderName: provider.auth_header_name,
+          requestPath: provider.request_path,
+          extraHeaders: {},
+          timeoutMs: provider.timeout_ms,
+        },
+        credential: { plaintextSecret: '' },
+        requestId,
+      });
+      return {
+        ok: false,
+        supported: false,
+        outcome: unsupported.outcome ?? 'unsupported',
+        latency_ms: 0,
+        message: unsupported.messageSafe,
+        credential: toMaskedCredentialDto(cred),
+      };
+    }
+
     const secret = await this.encryptionService.decryptCredential(
       cred.encrypted_secret,
       provider.id,
       cred.id,
     );
-    const adapter = resolveAdapter(provider.adapter_type, provider.base_url, provider.name);
     let extraHeaders: Record<string, string> = {};
     try {
       extraHeaders = JSON.parse(provider.extra_headers_json) as Record<string, string>;
@@ -214,7 +249,7 @@ export class CredentialService {
       extraHeaders = {};
     }

-    let result;
+    let result: AdapterTestResult;
     try {
       result = await adapter.testConnection({
         provider: {
@@ -231,44 +266,134 @@ export class CredentialService {
         requestId,
       });
     } catch (err) {
-      result = {
+      result = classifyTestConnectionException(err, 0);
+    }
+
+    if (result.supported === false || result.outcome === 'unsupported') {
+      return {
         ok: false,
-        latencyMs: 0,
-        messageSafe: err instanceof Error ? err.message : 'Credential test failed.',
+        supported: false,
+        outcome: 'unsupported',
+        latency_ms: result.latencyMs,
+        message: result.messageSafe,
+        credential: toMaskedCredentialDto(cred),
       };
     }

+    const outcome: AdapterTestOutcome = result.outcome ?? (result.ok ? 'ok' : 'error');
     const now = nowMs();
-    await this.credentialsRepo.updateHealth(cred.id, {
-      health_status: result.ok ? 'healthy' : 'invalid',
-      cooldown_until: result.ok ? null : cred.cooldown_until,
-      consecutive_failures: result.ok ? 0 : cred.consecutive_failures + 1,
-      last_error_code: result.ok ? null : 'test_failed',
-      last_tested_at: now,
-      updated_at: now,
-    });
+    const appliedRetryAfter = await this.applyTestHealthOutcome(
+      cred,
+      provider.name,
+      result,
+      outcome,
+      now,
+    );

     if (result.quotaSnapshots && result.quotaSnapshots.length > 0) {
       await this.quotaService.saveSnapshots(provider.id, cred.id, result.quotaSnapshots);
     }

-    if (!result.ok) {
+    const updated = await this.credentialsRepo.findById(id);
+    return {
+      ok: result.ok,
+      supported: true,
+      outcome,
+      latency_ms: result.latencyMs,
+      message: result.messageSafe,
+      ...(result.providerStatus !== undefined ? { provider_status: result.providerStatus } : {}),
+      ...(appliedRetryAfter !== undefined ? { retry_after_seconds: appliedRetryAfter } : {}),
+      credential: toMaskedCredentialDto(updated!),
+    };
+  }
+
+  private async applyTestHealthOutcome(
+    cred: CredentialRow,
+    providerName: string,
+    result: AdapterTestResult,
+    outcome: AdapterTestOutcome,
+    now: number,
+  ): Promise<number | undefined> {
+    if (result.ok) {
+      await this.credentialsRepo.updateHealth(cred.id, {
+        health_status: 'healthy',
+        cooldown_until: null,
+        consecutive_failures: 0,
+        last_error_code: null,
+        last_tested_at: now,
+        updated_at: now,
+      });
+      return undefined;
+    }
+
+    const nextFailures = cred.consecutive_failures + 1;
+    if (outcome === 'auth_failed' || result.credentialInvalid) {
+      await this.credentialsRepo.updateHealth(cred.id, {
+        health_status: 'invalid',
+        cooldown_until: cred.cooldown_until,
+        consecutive_failures: nextFailures,
+        last_error_code: result.providerCode ?? 'provider_auth_error',
+        last_tested_at: now,
+        updated_at: now,
+      });
       await this.alertsService.raiseDeduped({
         type: 'credential_invalid',
         severity: 'critical',
-        title: `Credential test failed: ${cred.label}`,
-        detail: result.messageSafe,
+        title: `Credential rejected by ${providerName}`,
+        detail: `Credential "${cred.label}": ${result.messageSafe}`,
         resourceType: 'credential',
         resourceId: cred.id,
       });
+      return undefined;
     }

-    const updated = await this.credentialsRepo.findById(id);
-    return {
-      ok: result.ok,
-      latency_ms: result.latencyMs,
-      message: result.messageSafe,
-      credential: toMaskedCredentialDto(updated!),
-    };
+    if (outcome === 'rate_limited') {
+      const policy = await this.routingRepo?.getActivePolicy().catch(() => null);
+      const baseCooldownSec = policy?.cooldown_seconds ?? 60;
+      const cooldownSec =
+        result.retryAfterSeconds !== undefined
+          ? clampCooldownSeconds(result.retryAfterSeconds)
+          : Math.min(
+              MAX_BACKOFF_SECONDS,
+              clampCooldownSeconds(baseCooldownSec * Math.min(8, 2 ** Math.max(0, nextFailures - 1))),
+            );
+      await this.credentialsRepo.updateHealth(cred.id, {
+        health_status: cred.health_status === 'invalid' ? 'invalid' : 'cooldown',
+        cooldown_until: now + cooldownSec * 1000,
+        consecutive_failures: nextFailures,
+        last_error_code: 'rate_limited',
+        last_tested_at: now,
+        updated_at: now,
+      });
+      await this.alertsService.raiseDeduped({
+        type: 'provider_rate_limited',
+        severity: 'warning',
+        title: `${providerName} credential cooling down`,
+        detail: `Credential "${cred.label}" rate-limited for ${cooldownSec}s during connection test.`,
+        resourceType: 'credential',
+        resourceId: cred.id,
+      });
+      return cooldownSec;
+    }
+
+    const transientErrorCode =
+      outcome === 'timeout'
+        ? 'provider_timeout'
+        : outcome === 'network_error'
+          ? 'network_error'
+          : outcome === 'redirect'
+            ? 'unexpected_redirect'
+            : result.providerCode ??
+              (result.providerStatus !== undefined ? `http_${result.providerStatus}` : 'test_failed');
+
+    await this.credentialsRepo.updateHealth(cred.id, {
+      health_status: cred.health_status === 'invalid' ? 'invalid' : 'degraded',
+      cooldown_until: cred.cooldown_until,
+      consecutive_failures: nextFailures,
+      last_error_code: transientErrorCode,
+      last_tested_at: now,
+      updated_at: now,
+    });
+    return undefined;
   }
 }
diff --git a/backend/src/services/gateway-key.service.ts b/backend/src/services/gateway-key.service.ts
index fb6b9c0..8beccfe 100644
--- a/backend/src/services/gateway-key.service.ts
+++ b/backend/src/services/gateway-key.service.ts
@@ -100,6 +100,47 @@ export class GatewayKeyService {
     return toMaskedKeyDto(updated!);
   }

+  async update(
+    id: string,
+    input: { label?: string; enabled?: boolean; rate_limit_per_min?: number | null },
+  ): Promise<MaskedKeyDto> {
+    const existing = await this.keysRepo.findById(id);
+    if (!existing) {
+      throw new RelayNestError({
+        httpStatus: 404,
+        code: 'not_found',
+        message: 'Gateway API key not found.',
+        type: 'invalid_request_error',
+        retryable: false,
+      });
+    }
+
+    if (existing.revoked_at !== null && input.enabled === true) {
+      throw new RelayNestError({
+        httpStatus: 409,
+        code: 'conflict',
+        message: 'Revoked gateway API keys cannot be re-enabled.',
+        type: 'invalid_request_error',
+        retryable: false,
+      });
+    }
+
+    await this.keysRepo.update(id, {
+      label: input.label,
+      enabled: input.enabled !== undefined ? (input.enabled ? 1 : 0) : undefined,
+      rate_limit_per_min: input.rate_limit_per_min,
+    });
+
+    await this.auditService.record('key.update', 'gateway_client', id, {
+      label: input.label,
+      enabled: input.enabled,
+      rate_limit_per_min: input.rate_limit_per_min,
+    });
+
+    const updated = await this.keysRepo.findById(id);
+    return toMaskedKeyDto(updated!);
+  }
+
   async rotate(id: string): Promise<{ revoked: MaskedKeyDto; created: MaskedKeyDto & { key: string } }> {
     const existing = await this.keysRepo.findById(id);
     if (!existing) {
diff --git a/backend/src/services/hosting-metrics.service.ts b/backend/src/services/hosting-metrics.service.ts
index 26ff091..66fe715 100644
--- a/backend/src/services/hosting-metrics.service.ts
+++ b/backend/src/services/hosting-metrics.service.ts
@@ -148,6 +148,12 @@ export class HostingMetricsService {

     const cfWorkerReq = await this.readCloudflareMetricEnvelope('worker_requests_daily', 'requests', now, cfStaleAfterMs);
     const cfWorkerErr = await this.readCloudflareMetricEnvelope('worker_errors_daily', 'errors', now, cfStaleAfterMs);
+    const cfWorkerSubrequests = await this.readCloudflareMetricEnvelope(
+      'worker_subrequests_daily',
+      'subrequests',
+      now,
+      cfStaleAfterMs,
+    );
     const cfWorkerCpu = await this.readCloudflareMetricEnvelope('worker_cpu_p50_us', 'us', now, cfStaleAfterMs);

     let localGatewayRequests: MetricEnvelope;
@@ -219,6 +225,7 @@ export class HostingMetricsService {
       analytics_configured: Boolean(this.env.CF_ANALYTICS_TOKEN && this.env.CF_ACCOUNT_ID),
       worker_requests: cfWorkerReq,
       worker_errors: cfWorkerErr,
+      worker_subrequests_daily: cfWorkerSubrequests,
       worker_cpu_p50_us: cfWorkerCpu,
       gateway_requests: localGatewayRequests,
       d1_rows_written: d1RowsWritten,
diff --git a/backend/src/services/provider.service.ts b/backend/src/services/provider.service.ts
index afe0898..0d379f9 100644
--- a/backend/src/services/provider.service.ts
+++ b/backend/src/services/provider.service.ts
@@ -7,7 +7,9 @@ import { AuditService } from './audit.service';
 import { AlertsService } from './alerts.service';
 import { QuotaService } from './quota.service';
 import { invalidatePublicModelsCache } from './cache';
+import type { AdapterTestOutcome, AdapterTestResult } from '../adapters/adapter.interface';
 import { resolveAdapter } from '../adapters';
+import { classifyTestConnectionException } from '../adapters/normalize';
 import { RelayNestError } from '../utils/errors';
 import { validateExtraHeaders, validateProviderUrl } from '../utils/ssrf';
 import { nowMs } from '../utils/time';
@@ -30,6 +32,7 @@ export interface ProviderDto {
   circuit_open_until: number | null;
   last_error_code: string | null;
   last_health_check_at: number | null;
+  last_failure_at: number | null;
   created_at: number;
   updated_at: number;
 }
@@ -59,6 +62,7 @@ export function toProviderDto(row: ProviderRow): ProviderDto {
     circuit_open_until: row.circuit_open_until,
     last_error_code: row.last_error_code,
     last_health_check_at: row.last_health_check_at,
+    last_failure_at: row.last_failure_at ?? null,
     created_at: row.created_at,
     updated_at: row.updated_at,
   };
@@ -270,8 +274,34 @@ export class ProviderService {
     await this.auditService.record('provider.delete', 'provider', id, { name: existing.name });
   }

+  async resetHealth(id: string): Promise<ProviderDto> {
+    const existing = await this.providersRepo.findById(id);
+    if (!existing) {
+      throw new RelayNestError({
+        httpStatus: 404,
+        code: 'not_found',
+        message: 'Provider not found.',
+        type: 'invalid_request_error',
+        retryable: false,
+      });
+    }
+
+    await this.providersRepo.resetHealthManual(id, nowMs());
+    await this.auditService.record('provider.reset_health', 'provider', id, {
+      name: existing.name,
+      previous_health_status: existing.health_status,
+      previous_consecutive_failures: existing.consecutive_failures,
+      had_open_circuit: existing.circuit_open_until !== null,
+    });
+
+    const updated = await this.providersRepo.findById(id);
+    return toProviderDto(updated!);
+  }
+
   async testConnection(id: string, requestId: string): Promise<{
     ok: boolean;
+    supported: boolean;
+    outcome: AdapterTestOutcome;
     latency_ms: number;
     message: string;
     credential_id?: string;
@@ -290,6 +320,31 @@ export class ProviderService {
     const hostAllowlist = await this.settingsService.getStringArray('security.provider_host_allowlist');
     validateProviderUrl(provider.base_url, { environment: this.env.ENVIRONMENT, hostAllowlist });

+    const adapter = resolveAdapter(provider.adapter_type, provider.base_url, provider.name);
+    if (provider.adapter_type === 'generic_http') {
+      const unsupported = await adapter.testConnection({
+        provider: {
+          id: provider.id,
+          name: provider.name,
+          baseUrl: provider.base_url,
+          authType: provider.auth_type,
+          authHeaderName: provider.auth_header_name,
+          requestPath: provider.request_path,
+          extraHeaders: {},
+          timeoutMs: provider.timeout_ms,
+        },
+        credential: { plaintextSecret: '' },
+        requestId,
+      });
+      return {
+        ok: false,
+        supported: false,
+        outcome: unsupported.outcome ?? 'unsupported',
+        latency_ms: 0,
+        message: unsupported.messageSafe,
+      };
+    }
+
     const creds = await this.credentialsRepo.listByProvider(id);
     const activeCred = creds.find((c) => c.enabled === 1) ?? creds[0];
     if (!activeCred) {
@@ -307,7 +362,6 @@ export class ProviderService {
       provider.id,
       activeCred.id,
     );
-    const adapter = resolveAdapter(provider.adapter_type, provider.base_url, provider.name);
     let extraHeaders: Record<string, string> = {};
     try {
       extraHeaders = JSON.parse(provider.extra_headers_json) as Record<string, string>;
@@ -315,7 +369,7 @@ export class ProviderService {
       extraHeaders = {};
     }

-    let result;
+    let result: AdapterTestResult;
     try {
       result = await adapter.testConnection({
         provider: {
@@ -332,19 +386,31 @@ export class ProviderService {
         requestId,
       });
     } catch (err) {
-      result = {
+      result = classifyTestConnectionException(err, 0);
+    }
+
+    if (result.supported === false || result.outcome === 'unsupported') {
+      return {
         ok: false,
-        latencyMs: 0,
-        messageSafe: err instanceof Error ? err.message : 'Connection test failed.',
+        supported: false,
+        outcome: 'unsupported',
+        latency_ms: result.latencyMs,
+        message: result.messageSafe,
+        credential_id: activeCred.id,
       };
     }

+    const outcome: AdapterTestOutcome = result.outcome ?? (result.ok ? 'ok' : 'error');
     const now = nowMs();
     await this.providersRepo.updateHealth(provider.id, {
       health_status: result.ok ? 'healthy' : 'degraded',
       consecutive_failures: result.ok ? 0 : provider.consecutive_failures + 1,
       circuit_open_until: result.ok ? null : provider.circuit_open_until,
-      last_error_code: result.ok ? null : 'test_failed',
+      last_error_code: result.ok
+        ? null
+        : outcome === 'timeout'
+          ? 'provider_timeout'
+          : (result.providerCode ?? outcome ?? 'test_failed'),
       last_health_check_at: now,
       updated_at: now,
     });
@@ -366,6 +432,8 @@ export class ProviderService {

     return {
       ok: result.ok,
+      supported: true,
+      outcome,
       latency_ms: result.latencyMs,
       message: result.messageSafe,
       credential_id: activeCred.id,
diff --git a/backend/src/services/usage.service.ts b/backend/src/services/usage.service.ts
index 0afcec2..875d6cc 100644
--- a/backend/src/services/usage.service.ts
+++ b/backend/src/services/usage.service.ts
@@ -1,4 +1,8 @@
 import { UsageRepository, type GatewayRequestRow, type UsageEventRow } from '../repositories/usage.repository';
+import {
+  sliceCompositeCursorPage,
+  type PaginationCursor,
+} from '../middleware/validation.middleware';
 import { safeLog } from '../utils/redact';
 import { utcDateString } from '../utils/time';

@@ -47,12 +51,40 @@ export class UsageService {
     };
   }

-  async listEvents(limit = 50, cursorCreatedAt?: number) {
-    const rows = await this.usageRepo.listUsageEvents(limit, cursorCreatedAt);
-    const nextCursor = rows.length === limit ? String(rows[rows.length - 1]!.created_at) : null;
+  async listEvents(limit = 50, cursor?: PaginationCursor | number) {
+    const rows = await this.usageRepo.listUsageEvents(limit + 1, cursor);
+    return sliceCompositeCursorPage(rows, limit);
+  }
+
+  async listRequests(params: {
+    limit?: number;
+    cursor?: PaginationCursor | number;
+    status?: GatewayRequestRow['status'];
+    clientId?: string;
+    model?: string;
+    sinceMs?: number;
+  }) {
+    const limit = params.limit ?? 50;
+    const rows = await this.usageRepo.listGatewayRequests({
+      ...params,
+      limit: limit + 1,
+    });
+    const page = sliceCompositeCursorPage(rows, limit);
     return {
-      items: rows,
-      next_cursor: nextCursor,
+      items: page.items.map((r) => ({
+        request_id: r.id,
+        id: r.id,
+        client_id: r.client_id,
+        model_requested: r.model_requested,
+        model_resolved: r.model_resolved,
+        status: r.status,
+        http_status: r.http_status,
+        attempts: r.attempts,
+        error_code: r.error_code,
+        duration_ms: r.duration_ms,
+        created_at: r.created_at,
+      })),
+      next_cursor: page.next_cursor,
     };
   }
 }
diff --git a/backend/tests/phase1b-correctness.test.ts b/backend/tests/phase1b-correctness.test.ts
new file mode 100644
index 0000000..7fe1226
--- /dev/null
+++ b/backend/tests/phase1b-correctness.test.ts
@@ -0,0 +1,761 @@
+import { afterEach, beforeEach, describe, expect, it } from 'vitest';
+import { createApp } from '../src/index';
+import { CredentialsRepository } from '../src/repositories/credentials.repository';
+import { ProvidersRepository } from '../src/repositories/providers.repository';
+import { InMemoryIpLimiter } from '../src/services/rate-limit.service';
+import { MockFetchController, jsonResponse } from './helpers/mock-fetch';
+import { createTestEnv, TEST_ADMIN_TOKEN } from './helpers/test-env';
+
+describe('Phase 1B — Targeted Backend Correctness & Additive Admin Readiness', () => {
+  const mockFetch = new MockFetchController();
+
+  beforeEach(() => {
+    mockFetch.install();
+    mockFetch.reset();
+  });
+
+  afterEach(() => {
+    mockFetch.restore();
+  });
+
+  async function adminRequest(
+    app: ReturnType<typeof createApp>,
+    bundle: Awaited<ReturnType<typeof createTestEnv>>,
+    method: string,
+    path: string,
+    body?: unknown,
+  ) {
+    const res = await app.request(
+      path,
+      {
+        method,
+        headers: {
+          authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
+          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
+        },
+        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
+      },
+      bundle.env,
+      bundle.ctx,
+    );
+    const json = (await res.json()) as Record<string, unknown>;
+    return { status: res.status, headers: res.headers, json };
+  }
+
+  it('Task 1: applies ?since= filter accurately across group_by=day, provider, credential, and model', async () => {
+    const bundle = await createTestEnv();
+    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
+
+    const day1Ms = Date.UTC(2026, 11, 1, 10, 0, 0);
+    const day2Ms = Date.UTC(2026, 11, 8, 12, 0, 0);
+    const day3Ms = Date.UTC(2026, 11, 10, 15, 0, 0);
+    const sinceMs = Date.UTC(2026, 11, 8, 0, 0, 0);
+
+    // Seed usage_daily across 3 UTC days and 2 providers/credentials (p2/c2 only on day1)
+    const dailyRows = [
+      ['2026-12-01', 'prov_1', 'cred_1', 4, 3, 1, 1, 100, day1Ms],
+      ['2026-12-01', 'prov_2', 'cred_2', 5, 5, 0, 0, 200, day1Ms],
+      ['2026-12-08', 'prov_1', 'cred_1', 2, 2, 0, 0, 50, day2Ms],
+      ['2026-12-10', 'prov_1', 'cred_1', 3, 2, 1, 0, 75, day3Ms],
+    ] as const;
+
+    for (const [date, provId, credId, att, ok, fail, rl, tok, upd] of dailyRows) {
+      await bundle.db
+        .prepare(
+          `INSERT INTO usage_daily (
+            date, provider_id, credential_id, attempts_count, success_count, failure_count,
+            provider_rate_limit_count, provider_input_tokens, provider_output_tokens,
+            provider_total_tokens, estimated_input_tokens, estimated_output_tokens,
+            estimated_total_tokens, updated_at
+          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, 0, 0, ?)`,
+        )
+        .bind(date, provId, credId, att, ok, fail, rl, tok, tok, upd)
+        .run();
+    }
+
+    // Seed matching usage_events for group_by=model
+    const eventRows = [
+      ['ue_old', 'req_1', 1, 'prov_1', 'cred_1', 'fast-old', 'success', 100, 'provider_reported', day1Ms],
+      ['ue_new_1', 'req_2', 1, 'prov_1', 'cred_1', 'fast-new', 'success', 50, 'provider_reported', day2Ms],
+      ['ue_new_2', 'req_3', 1, 'prov_1', 'cred_1', 'fast-new', 'error', 0, 'unavailable', day3Ms],
+    ] as const;
+
+    for (const [id, reqId, attNo, provId, credId, modelId, status, tot, tokSrc, createdAt] of eventRows) {
+      await bundle.db
+        .prepare(
+          `INSERT INTO usage_events (
+            id, request_id, attempt_no, client_id, provider_id, credential_id,
+            model_group_public_id, model_upstream_id, status, http_status, error_code,
+            retryable, input_tokens, output_tokens, total_tokens, token_source,
+            duration_ms, created_at
+          ) VALUES (?, ?, ?, 'cli_1', ?, ?, ?, 'up-1', ?, 200, NULL, 0, ?, 0, ?, ?, 10, ?)`,
+        )
+        .bind(id, reqId, attNo, provId, credId, modelId, status, tot, tot, tokSrc, createdAt)
+        .run();
+    }
+
+    // 1. group_by=day with ?since= excludes 2026-12-01
+    const byDay = await adminRequest(
+      app,
+      bundle,
+      'GET',
+      `/admin/v1/usage/summary?group_by=day&since=${sinceMs}`,
+    );
+    expect(byDay.status).toBe(200);
+    const dayData = byDay.json.data as {
+      group_by: string;
+      source: string;
+      coverage: string;
+      items: Array<Record<string, unknown>>;
+    };
+    expect(dayData.group_by).toBe('day');
+    expect(dayData.source).toBe('local_d1_observed');
+    expect(dayData.items.map((r) => r.date)).toEqual(['2026-12-10', '2026-12-08']);
+
+    // 2. group_by=provider with ?since= excludes day1 (prov_2 disappears, prov_1 sums only 2 + 3 = 5)
+    const byProvider = await adminRequest(
+      app,
+      bundle,
+      'GET',
+      `/admin/v1/usage/summary?group_by=provider&since=${sinceMs}`,
+    );
+    expect(byProvider.status).toBe(200);
+    const provItems = (byProvider.json.data as { items: Array<Record<string, unknown>> }).items;
+    expect(provItems).toHaveLength(1);
+    expect(provItems[0]!.provider_id).toBe('prov_1');
+    expect(provItems[0]!.attempts_count).toBe(5);
+    expect(provItems[0]!.provider_total_tokens).toBe(125);
+
+    // 3. group_by=credential with ?since= excludes day1 (cred_2 disappears, cred_1 sums 5)
+    const byCredential = await adminRequest(
+      app,
+      bundle,
+      'GET',
+      `/admin/v1/usage/summary?group_by=credential&since=${sinceMs}`,
+    );
+    expect(byCredential.status).toBe(200);
+    const credItems = (byCredential.json.data as { items: Array<Record<string, unknown>> }).items;
+    expect(credItems).toHaveLength(1);
+    expect(credItems[0]!.credential_id).toBe('cred_1');
+    expect(credItems[0]!.attempts_count).toBe(5);
+    expect(credItems[0]!.provider_total_tokens).toBe(125);
+
+    // 4. group_by=model with ?since= excludes fast-old
+    const byModel = await adminRequest(
+      app,
+      bundle,
+      'GET',
+      `/admin/v1/usage/summary?group_by=model&since=${sinceMs}`,
+    );
+    expect(byModel.status).toBe(200);
+    const modelItems = (byModel.json.data as { items: Array<Record<string, unknown>> }).items;
+    expect(modelItems).toHaveLength(1);
+    expect(modelItems[0]!.model_group_public_id).toBe('fast-new');
+    expect(modelItems[0]!.attempts_count).toBe(2);
+    expect(modelItems[0]!.success_count).toBe(1);
+    expect(modelItems[0]!.failure_count).toBe(1);
+
+    // Unfiltered still returns all rows
+    const unfiltered = await adminRequest(app, bundle, 'GET', '/admin/v1/usage/summary?group_by=provider');
+    expect(
+      ((unfiltered.json.data as { items: Array<Record<string, unknown>> }).items).length,
+    ).toBe(2);
+  });
+
+  it('Task 2: returns explicit non-mutating unsupported result for generic_http provider & credential tests without degrading health, circuit, or raising alerts', async () => {
+    const bundle = await createTestEnv();
+    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
+
+    const created = await adminRequest(app, bundle, 'POST', '/admin/v1/providers', {
+      name: 'CustomHttpSvc',
+      base_url: 'https://custom.example.com',
+      adapter_type: 'generic_http',
+      auth_type: 'custom_header',
+      auth_header_name: 'x-api-key',
+    });
+    expect(created.status).toBe(201);
+    const providerId = String((created.json.data as Record<string, unknown>).id);
+
+    // Test without any credential added -> explicit unsupported, non-mutating
+    const testNoCred = await adminRequest(
+      app,
+      bundle,
+      'POST',
+      `/admin/v1/providers/${providerId}/test`,
+    );
+    expect(testNoCred.status).toBe(200);
+    expect(testNoCred.json.data).toMatchObject({
+      ok: false,
+      supported: false,
+      outcome: 'unsupported',
+      latency_ms: 0,
+    });
+    expect(mockFetch.calls).toHaveLength(0);
+
+    // Add a credential and pre-populate circuit/failure state to confirm testing neither alters nor worsens it
+    const credCreate = await adminRequest(
+      app,
+      bundle,
+      'POST',
+      `/admin/v1/providers/${providerId}/credentials`,
+      { label: 'gen-key', secret: 'secret-token-value-1234' },
+    );
+    expect(credCreate.status).toBe(201);
+    const credId = String((credCreate.json.data as Record<string, unknown>).id);
+
+    const openUntil = Date.now() + 120_000;
+    const failureAt = Date.now() - 5_000;
+    await bundle.db
+      .prepare(
+        `UPDATE providers SET
+          health_status = 'unknown',
+          consecutive_failures = 2,
+          circuit_open_until = ?,
+          last_error_code = 'prior_runtime_err',
+          last_health_check_at = NULL,
+          last_failure_at = ?
+         WHERE id = ?`,
+      )
+      .bind(openUntil, failureAt, providerId)
+      .run();
+
+    const pTest = await adminRequest(app, bundle, 'POST', `/admin/v1/providers/${providerId}/test`);
+    expect(pTest.status).toBe(200);
+    expect(pTest.json.data).toMatchObject({
+      ok: false,
+      supported: false,
+      outcome: 'unsupported',
+      latency_ms: 0,
+    });
+    expect(mockFetch.calls).toHaveLength(0);
+
+    const provRow = await new ProvidersRepository(bundle.db).findById(providerId);
+    expect(provRow?.health_status).toBe('unknown');
+    expect(provRow?.consecutive_failures).toBe(2);
+    expect(provRow?.circuit_open_until).toBe(openUntil);
+    expect(provRow?.last_error_code).toBe('prior_runtime_err');
+    expect(provRow?.last_health_check_at).toBeNull();
+    expect(provRow?.last_failure_at).toBe(failureAt);
+
+    // Testing generic_http credential is likewise non-mutating and alert-free
+    const cTest = await adminRequest(app, bundle, 'POST', `/admin/v1/credentials/${credId}/test`);
+    expect(cTest.status).toBe(200);
+    expect(cTest.json.data).toMatchObject({
+      ok: false,
+      supported: false,
+      outcome: 'unsupported',
+      latency_ms: 0,
+    });
+    expect(mockFetch.calls).toHaveLength(0);
+
+    const credRow = await new CredentialsRepository(bundle.db).findById(credId);
+    expect(credRow?.health_status).toBe('unknown');
+    expect(credRow?.consecutive_failures).toBe(0);
+    expect(credRow?.last_error_code).toBeNull();
+    expect(credRow?.last_tested_at).toBeNull();
+
+    const alertsCount = await bundle.db
+      .prepare('SELECT COUNT(*) AS cnt FROM alert_events')
+      .first<{ cnt: number }>();
+    expect(Number(alertsCount?.cnt ?? -1)).toBe(0);
+  });
+
+  it('Task 3: classifies 503, network timeout, network error, 429, and 401/403 credential tests accurately without invalidating credentials on transient failures', async () => {
+    const bundle = await createTestEnv();
+    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
+
+    const pRes = await adminRequest(app, bundle, 'POST', '/admin/v1/providers', {
+      name: 'OpenAI-Custom',
+      base_url: 'https://api.example.com/v1',
+      adapter_type: 'openai_compatible',
+      auth_type: 'bearer',
+    });
+    expect(pRes.status).toBe(201);
+    const providerId = String((pRes.json.data as Record<string, unknown>).id);
+
+    const cRes = await adminRequest(
+      app,
+      bundle,
+      'POST',
+      `/admin/v1/providers/${providerId}/credentials`,
+      { label: 'primary-key', secret: 'sk-test-credential-secret-123456' },
+    );
+    expect(cRes.status).toBe(201);
+    const credId = String((cRes.json.data as Record<string, unknown>).id);
+
+    const credsRepo = new CredentialsRepository(bundle.db);
+
+    // 1. 503 upstream failure -> 'upstream_unavailable', health_status = 'degraded', still routing-eligible, no credential_invalid alert
+    mockFetch.enqueue(() => jsonResponse({ error: { message: 'Overloaded' } }, 503));
+    const res503 = await adminRequest(app, bundle, 'POST', `/admin/v1/credentials/${credId}/test`);
+    expect(res503.status).toBe(200);
+    expect(res503.json.data).toMatchObject({
+      ok: false,
+      supported: true,
+      outcome: 'upstream_unavailable',
+      provider_status: 503,
+    });
+    let cred = (res503.json.data as { credential: Record<string, unknown> }).credential;
+    expect(cred.health_status).toBe('degraded');
+    expect(cred.last_error_code).toBe('http_503');
+    expect((await credsRepo.listEligibleByProviders([providerId], Date.now())).map((c) => c.id)).toEqual([
+      credId,
+    ]);
+
+    // 2. Network timeout (TimeoutError) -> 'timeout', health_status = 'degraded', NOT 'invalid'
+    mockFetch.enqueue(() => {
+      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
+    });
+    const resTimeout = await adminRequest(app, bundle, 'POST', `/admin/v1/credentials/${credId}/test`);
+    expect(resTimeout.status).toBe(200);
+    expect(resTimeout.json.data).toMatchObject({
+      ok: false,
+      supported: true,
+      outcome: 'timeout',
+    });
+    cred = (resTimeout.json.data as { credential: Record<string, unknown> }).credential;
+    expect(cred.health_status).toBe('degraded');
+    expect(cred.last_error_code).toBe('provider_timeout');
+
+    // 3. Generic network error -> 'network_error', health_status = 'degraded', NOT 'invalid'
+    mockFetch.enqueue(() => {
+      throw new TypeError('fetch failed: DNS resolution error');
+    });
+    const resNetErr = await adminRequest(app, bundle, 'POST', `/admin/v1/credentials/${credId}/test`);
+    expect(resNetErr.status).toBe(200);
+    expect(resNetErr.json.data).toMatchObject({
+      ok: false,
+      supported: true,
+      outcome: 'network_error',
+    });
+    cred = (resNetErr.json.data as { credential: Record<string, unknown> }).credential;
+    expect(cred.health_status).toBe('degraded');
+    expect(cred.last_error_code).toBe('network_error');
+
+    // 4. 429 rate limit with Retry-After -> 'rate_limited', health_status = 'cooldown', NOT 'invalid'
+    mockFetch.enqueue(
+      () =>
+        new Response(JSON.stringify({ error: { message: 'Slow down' } }), {
+          status: 429,
+          headers: { 'content-type': 'application/json', 'retry-after': '45' },
+        }),
+    );
+    const res429 = await adminRequest(app, bundle, 'POST', `/admin/v1/credentials/${credId}/test`);
+    expect(res429.status).toBe(200);
+    expect(res429.json.data).toMatchObject({
+      ok: false,
+      supported: true,
+      outcome: 'rate_limited',
+      provider_status: 429,
+      retry_after_seconds: 45,
+    });
+    cred = (res429.json.data as { credential: Record<string, unknown> }).credential;
+    expect(cred.health_status).toBe('cooldown');
+    expect(cred.last_error_code).toBe('rate_limited');
+    expect(Number(cred.cooldown_until)).toBeGreaterThan(Date.now() + 30_000);
+
+    // Ensure ZERO credential_invalid alerts have been emitted before any 401/403
+    const invalidAlertsBefore = await bundle.db
+      .prepare("SELECT COUNT(*) AS cnt FROM alert_events WHERE type = 'credential_invalid'")
+      .first<{ cnt: number }>();
+    expect(Number(invalidAlertsBefore?.cnt ?? -1)).toBe(0);
+
+    // 5. 401 and 403 authentication failures -> 'auth_failed', health_status = 'invalid', critical alert
+    mockFetch.enqueue(() => jsonResponse({ error: { message: 'Invalid API key' } }, 401));
+    const res401 = await adminRequest(app, bundle, 'POST', `/admin/v1/credentials/${credId}/test`);
+    expect(res401.status).toBe(200);
+    expect(res401.json.data).toMatchObject({
+      ok: false,
+      supported: true,
+      outcome: 'auth_failed',
+      provider_status: 401,
+    });
+    cred = (res401.json.data as { credential: Record<string, unknown> }).credential;
+    expect(cred.health_status).toBe('invalid');
+
+    mockFetch.enqueue(() => jsonResponse({ error: { message: 'Forbidden' } }, 403));
+    const res403 = await adminRequest(app, bundle, 'POST', `/admin/v1/credentials/${credId}/test`);
+    expect(res403.status).toBe(200);
+    expect(res403.json.data).toMatchObject({
+      ok: false,
+      supported: true,
+      outcome: 'auth_failed',
+      provider_status: 403,
+    });
+    cred = (res403.json.data as { credential: Record<string, unknown> }).credential;
+    expect(cred.health_status).toBe('invalid');
+
+    const invalidAlertsAfter = await bundle.db
+      .prepare("SELECT COUNT(*) AS cnt FROM alert_events WHERE type = 'credential_invalid'")
+      .first<{ cnt: number }>();
+    expect(Number(invalidAlertsAfter?.cnt ?? 0)).toBeGreaterThanOrEqual(1);
+
+    // Confirm an already-invalid credential stays invalid on a subsequent transient 503
+    mockFetch.enqueue(() => jsonResponse({ error: { message: 'Busy' } }, 503));
+    const res503WhileInvalid = await adminRequest(
+      app,
+      bundle,
+      'POST',
+      `/admin/v1/credentials/${credId}/test`,
+    );
+    expect((res503WhileInvalid.json.data as { credential: Record<string, unknown> }).credential.health_status).toBe(
+      'invalid',
+    );
+  });
+
+  it('Task 4: paginates usage_events and audit_events with stable composite (created_at, id) cursors across same-millisecond ties', async () => {
+    const bundle = await createTestEnv();
+    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
+
+    const tSame = 1_765_400_000_000;
+    const tNewer = tSame + 100;
+    const tOlder = tSame - 100;
+
+    // 4 items (exact multiple of limit=2) and then 5th item to verify exact-page vs remainder boundary
+    const usageSeeds: Array<[string, number]> = [
+      ['ue_05_newer', tNewer],
+      ['ue_04_tie_d', tSame],
+      ['ue_03_tie_c', tSame],
+      ['ue_02_tie_b', tSame],
+      ['ue_01_older', tOlder],
+    ];
+    for (const [id, ts] of usageSeeds) {
+      await bundle.db
+        .prepare(
+          `INSERT INTO usage_events (
+            id, request_id, attempt_no, client_id, provider_id, credential_id,
+            model_group_public_id, model_upstream_id, status, http_status, error_code,
+            retryable, input_tokens, output_tokens, total_tokens, token_source,
+            duration_ms, created_at
+          ) VALUES (?, 'req_t', 1, 'cli_1', 'prov_1', 'cred_1', 'fast', 'up-1', 'success', 200, NULL, 0, 1, 1, 2, 'provider_reported', 5, ?)`,
+        )
+        .bind(id, ts)
+        .run();
+    }
+
+    const collectAllPages = async (basePath: string) => {
+      const seenIds: string[] = [];
+      let cursor: string | null = null;
+      const cursors: string[] = [];
+      for (let guard = 0; guard < 10; guard += 1) {
+        const url = cursor ? `${basePath}&cursor=${encodeURIComponent(cursor)}` : basePath;
+        const res = await adminRequest(app, bundle, 'GET', url);
+        expect(res.status).toBe(200);
+        const page = res.json.data as {
+          items: Array<{ id: string; created_at: number }>;
+          next_cursor: string | null;
+        };
+        for (const item of page.items) {
+          seenIds.push(item.id);
+        }
+        if (page.next_cursor === null) break;
+        cursors.push(page.next_cursor);
+        cursor = page.next_cursor;
+      }
+      return { seenIds, cursors };
+    };
+
+    const usagePaged = await collectAllPages('/admin/v1/usage/events?limit=2');
+    expect(usagePaged.seenIds).toEqual([
+      'ue_05_newer',
+      'ue_04_tie_d',
+      'ue_03_tie_c',
+      'ue_02_tie_b',
+      'ue_01_older',
+    ]);
+    expect(new Set(usagePaged.seenIds).size).toBe(5);
+    expect(usagePaged.cursors[0]).toBe(`${tSame}:ue_04_tie_d`);
+    expect(usagePaged.cursors[1]).toBe(`${tSame}:ue_02_tie_b`);
+
+    // Exact-multiple termination (delete oldest row -> 4 rows, limit=2 -> page 2 returns next_cursor: null)
+    await bundle.db.prepare("DELETE FROM usage_events WHERE id = 'ue_01_older'").run();
+    const p1Exact = await adminRequest(app, bundle, 'GET', '/admin/v1/usage/events?limit=2');
+    const c1 = (p1Exact.json.data as { next_cursor: string | null }).next_cursor;
+    expect(c1).toBe(`${tSame}:ue_04_tie_d`);
+    const p2Exact = await adminRequest(
+      app,
+      bundle,
+      'GET',
+      `/admin/v1/usage/events?limit=2&cursor=${encodeURIComponent(c1!)}`,
+    );
+    expect((p2Exact.json.data as { items: unknown[]; next_cursor: string | null }).items).toHaveLength(2);
+    expect((p2Exact.json.data as { next_cursor: string | null }).next_cursor).toBeNull();
+
+    // Same-millisecond tie pagination for audit_events
+    const auditSeeds: Array<[string, number]> = [
+      ['aud_05_newer', tNewer],
+      ['aud_04_tie_d', tSame],
+      ['aud_03_tie_c', tSame],
+      ['aud_02_tie_b', tSame],
+      ['aud_01_older', tOlder],
+    ];
+    for (const [id, ts] of auditSeeds) {
+      await bundle.db
+        .prepare(
+          `INSERT INTO audit_events (id, actor, action, resource_type, resource_id, safe_metadata_json, created_at)
+           VALUES (?, 'owner', 'key.update', 'gateway_client', 'k1', '{}', ?)`,
+        )
+        .bind(id, ts)
+        .run();
+    }
+
+    const auditPaged = await collectAllPages('/admin/v1/audit?limit=2');
+    expect(auditPaged.seenIds).toEqual([
+      'aud_05_newer',
+      'aud_04_tie_d',
+      'aud_03_tie_c',
+      'aud_02_tie_b',
+      'aud_01_older',
+    ]);
+    expect(new Set(auditPaged.seenIds).size).toBe(5);
+    expect(auditPaged.cursors[0]).toBe(`${tSame}:aud_04_tie_d`);
+    expect(auditPaged.cursors[1]).toBe(`${tSame}:aud_02_tie_b`);
+
+    // Malformed composite cursors return 422, while legacy numeric timestamp cursor remains supported
+    const badCursor1 = await adminRequest(app, bundle, 'GET', '/admin/v1/audit?cursor=bad_value');
+    expect(badCursor1.status).toBe(422);
+    const badCursor2 = await adminRequest(app, bundle, 'GET', '/admin/v1/audit?cursor=12345:');
+    expect(badCursor2.status).toBe(422);
+    const legacyCursor = await adminRequest(app, bundle, 'GET', `/admin/v1/audit?cursor=${tSame}&limit=10`);
+    expect(legacyCursor.status).toBe(200);
+    expect((legacyCursor.json.data as { items: Array<{ id: string }> }).items.map((r) => r.id)).toEqual([
+      'aud_01_older',
+    ]);
+  });
+
+  it('Task 5: exposes GET /requests, PATCH /keys/:id, POST /providers/:id/reset-health, Provider last_failure_at, and Hosting worker_subrequests_daily while preserving Stage 0-4 compatibility', async () => {
+    const bundle = await createTestEnv({
+      CF_ANALYTICS_TOKEN: 'cf-test-token',
+      CF_ACCOUNT_ID: 'cf-test-account',
+    });
+    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(500) });
+
+    // 1. Provider + last_failure_at + POST /providers/:id/reset-health
+    const pCreate = await adminRequest(app, bundle, 'POST', '/admin/v1/providers', {
+      name: 'ResettableProv',
+      base_url: 'https://api.example.com/v1',
+      adapter_type: 'openai_compatible',
+      auth_type: 'bearer',
+    });
+    expect(pCreate.status).toBe(201);
+    const provId = String((pCreate.json.data as Record<string, unknown>).id);
+    expect((pCreate.json.data as Record<string, unknown>).last_failure_at).toBeNull();
+
+    const failTime = Date.now() - 1000;
+    const providersRepo = new ProvidersRepository(bundle.db);
+    await providersRepo.recordFailureAtomic(provId, {
+      now: failTime,
+      windowMs: 300_000,
+      threshold: 1,
+      circuitCooldownMs: 300_000,
+      maxCircuitCooldownMs: 86_400_000,
+      errorCode: 'provider_error',
+    });
+
+    const pGet = await adminRequest(app, bundle, 'GET', `/admin/v1/providers/${provId}`);
+    expect(pGet.status).toBe(200);
+    expect(pGet.json.data).toMatchObject({
+      health_status: 'cooldown',
+      consecutive_failures: 1,
+      last_failure_at: failTime,
+      last_error_code: 'provider_error',
+    });
+    expect(Number((pGet.json.data as Record<string, unknown>).circuit_open_until)).toBeGreaterThan(
+      failTime,
+    );
+
+    const pReset = await adminRequest(
+      app,
+      bundle,
+      'POST',
+      `/admin/v1/providers/${provId}/reset-health`,
+    );
+    expect(pReset.status).toBe(200);
+    expect(pReset.json.data).toMatchObject({
+      id: provId,
+      health_status: 'unknown',
+      consecutive_failures: 0,
+      circuit_open_until: null,
+      last_error_code: null,
+      last_failure_at: null,
+    });
+
+    const resetUnknown = await adminRequest(
+      app,
+      bundle,
+      'POST',
+      '/admin/v1/providers/prov_missing/reset-health',
+    );
+    expect(resetUnknown.status).toBe(404);
+
+    // 2. PATCH /admin/v1/keys/:id (edit label, rate_limit_per_min, enabled, reject re-enabling revoked keys)
+    const kCreate = await adminRequest(app, bundle, 'POST', '/admin/v1/keys', {
+      label: 'initial-phone',
+      rate_limit_per_min: 30,
+    });
+    expect(kCreate.status).toBe(201);
+    const keyData = kCreate.json.data as { id: string; key: string };
+    const keyId = keyData.id;
+    const keySecret = keyData.key;
+
+    const kPatchInvalid = await adminRequest(app, bundle, 'PATCH', `/admin/v1/keys/${keyId}`, {});
+    expect(kPatchInvalid.status).toBe(422);
+
+    const kPatch = await adminRequest(app, bundle, 'PATCH', `/admin/v1/keys/${keyId}`, {
+      label: 'renamed-phone',
+      rate_limit_per_min: null,
+      enabled: false,
+    });
+    expect(kPatch.status).toBe(200);
+    expect(kPatch.json.data).toMatchObject({
+      id: keyId,
+      label: 'renamed-phone',
+      enabled: false,
+      rate_limit_per_min: null,
+      revoked_at: null,
+    });
+    expect(JSON.stringify(kPatch.json)).not.toContain('key_hash');
+
+    // Disabled key is rejected on gateway immediately
+    const gwDisabled = await app.request(
+      '/v1/models',
+      { headers: { authorization: `Bearer ${keySecret}` } },
+      bundle.env,
+      bundle.ctx,
+    );
+    expect(gwDisabled.status).toBe(401);
+
+    // Re-enable non-revoked key restores gateway access
+    const kReenable = await adminRequest(app, bundle, 'PATCH', `/admin/v1/keys/${keyId}`, {
+      enabled: true,
+      rate_limit_per_min: 120,
+    });
+    expect(kReenable.status).toBe(200);
+    expect(kReenable.json.data).toMatchObject({ enabled: true, rate_limit_per_min: 120 });
+
+    const gwEnabled = await app.request(
+      '/v1/models',
+      { headers: { authorization: `Bearer ${keySecret}` } },
+      bundle.env,
+      bundle.ctx,
+    );
+    expect(gwEnabled.status).toBe(200);
+
+    // Revoking permanently forbids re-enabling via PATCH
+    const kRevoke = await adminRequest(app, bundle, 'POST', `/admin/v1/keys/${keyId}/revoke`);
+    expect(kRevoke.status).toBe(200);
+    const kEnableRevoked = await adminRequest(app, bundle, 'PATCH', `/admin/v1/keys/${keyId}`, {
+      enabled: true,
+    });
+    expect(kEnableRevoked.status).toBe(409);
+
+    // 3. GET /admin/v1/requests (paginated gateway_requests with composite cursor + filters)
+    const reqTsSame = Date.UTC(2026, 11, 10, 12, 0, 0);
+    const reqRows = [
+      ['req_04', keyId, 'auto', 'fast-a', 'success', 200, 1, null, 45, reqTsSame + 50],
+      ['req_03', keyId, 'fast-a', 'fast-a', 'provider_error', 502, 2, 'provider_error', 120, reqTsSame],
+      ['req_02', 'other_client', 'auto', 'fast-b', 'success', 200, 1, null, 30, reqTsSame],
+      ['req_01', keyId, 'missing', null, 'client_error', 404, 0, 'model_not_found', 5, reqTsSame - 1000],
+    ] as const;
+
+    for (const [id, cid, mReq, mRes, st, httpSt, att, errCd, dur, createdAt] of reqRows) {
+      await bundle.db
+        .prepare(
+          `INSERT INTO gateway_requests (
+            id, client_id, model_requested, model_resolved, status,
+            http_status, attempts, error_code, duration_ms, created_at
+          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
+        )
+        .bind(id, cid, mReq, mRes, st, httpSt, att, errCd, dur, createdAt)
+        .run();
+    }
+
+    const rPage1 = await adminRequest(app, bundle, 'GET', '/admin/v1/requests?limit=2');
+    expect(rPage1.status).toBe(200);
+    const rp1 = rPage1.json.data as { items: Array<Record<string, unknown>>; next_cursor: string | null };
+    expect(rp1.items.map((r) => r.request_id)).toEqual(['req_04', 'req_03']);
+    expect(rp1.next_cursor).toBe(`${reqTsSame}:req_03`);
+
+    const rPage2 = await adminRequest(
+      app,
+      bundle,
+      'GET',
+      `/admin/v1/requests?limit=2&cursor=${encodeURIComponent(rp1.next_cursor!)}`,
+    );
+    expect(rPage2.status).toBe(200);
+    const rp2 = rPage2.json.data as { items: Array<Record<string, unknown>>; next_cursor: string | null };
+    expect(rp2.items.map((r) => r.request_id)).toEqual(['req_02', 'req_01']);
+    expect(rp2.next_cursor).toBeNull();
+
+    const rFiltered = await adminRequest(
+      app,
+      bundle,
+      'GET',
+      `/admin/v1/requests?status=success&client_id=${keyId}&model=fast-a&since=${reqTsSame}`,
+    );
+    expect(rFiltered.status).toBe(200);
+    expect(
+      (rFiltered.json.data as { items: Array<Record<string, unknown>> }).items.map((r) => r.request_id),
+    ).toEqual(['req_04']);
+
+    const rBadStatus = await adminRequest(app, bundle, 'GET', '/admin/v1/requests?status=invalid_x');
+    expect(rBadStatus.status).toBe(422);
+
+    // 4. Hosting worker_subrequests_daily + Dashboard Stage 0-4 backward compatibility
+    mockFetch.enqueue(() =>
+      jsonResponse({
+        data: {
+          viewer: {
+            accounts: [
+              {
+                workersInvocationsAdaptive: [
+                  {
+                    sum: { requests: 1200, errors: 3, subrequests: 456 },
+                    quantiles: { cpuTimeP50: 1400 },
+                  },
+                ],
+              },
+            ],
+          },
+        },
+      }),
+    );
+
+    const refresh = await adminRequest(app, bundle, 'POST', '/admin/v1/hosting/refresh');
+    expect(refresh.status).toBe(200);
+    const refreshPayload = refresh.json.data as {
+      refresh: { updated: boolean };
+      report: Record<string, unknown>;
+    };
+    expect(refreshPayload.refresh.updated).toBe(true);
+    expect(refreshPayload.report.worker_subrequests_daily).toMatchObject({ value: 456 });
+
+    const hosting = await adminRequest(app, bundle, 'GET', '/admin/v1/hosting');
+    expect(hosting.status).toBe(200);
+    const hData = hosting.json.data as Record<string, unknown>;
+    expect(hData.worker_subrequests_daily).toMatchObject({
+      value: 456,
+      unit: 'subrequests',
+      source: 'cloudflare_api',
+      status: 'cloudflare_reported',
+      coverage: 'account_wide',
+      period: 'day',
+      stale: false,
+    });
+    expect(hData.worker_requests).toMatchObject({ value: 1200, status: 'cloudflare_reported' });
+
+    const dashboard = await adminRequest(app, bundle, 'GET', '/admin/v1/dashboard');
+    expect(dashboard.status).toBe(200);
+    const dashData = dashboard.json.data as {
+      gateway_base_url: string;
+      providers: Array<Record<string, unknown>>;
+      keys: Array<Record<string, unknown>>;
+      recent_requests: Array<Record<string, unknown>>;
+      hosting: Record<string, unknown>;
+    };
+    expect(dashData.gateway_base_url).toBe('https://relaynest-test.example.workers.dev/v1');
+    expect(dashData.providers[0]).toHaveProperty('last_failure_at');
+    expect(dashData.hosting.worker_subrequests_daily).toMatchObject({ value: 456 });
+    expect(dashData.recent_requests.length).toBeGreaterThanOrEqual(4);
+  });
+});
````
