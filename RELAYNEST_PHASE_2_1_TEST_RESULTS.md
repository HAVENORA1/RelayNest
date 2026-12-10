# RelayNest — Phase 2.1 Test Results

**Date:** `2026-12-10`  
**Host Environment:** `aarch64 Android` (Termux), `Node v26.13.1` (`node:sqlite` / SQLite `3.54.1`), `pnpm 12.22.0`.

---

## Verification Scope Matrix

| Verification Layer | Status | Scope / Notes |
|---|---|---|
| 1. Local TypeScript (`pnpm typecheck`) | **PASS** | `tsc -p tsconfig.json --noEmit && tsc -p tsconfig.test.json --noEmit` — 0 errors |
| 2. Local Worker Bundle (`esbuild`) | **PASS** | `src/index.ts` bundled cleanly as ESM (`484.9 kb`, 0 unresolved imports) |
| 3. Local Unit & Integration Tests (`pnpm test`) | **PASS** | **6 test files, 25/25 tests passed** (`node:sqlite` D1 + `MemoryKVNamespace` + `MockFetchController`) |
| 4. Cloudflare `workerd` Pool (`pnpm test:workers`) | **NOT VERIFIED** | Blocked on host: `workerd` fails on `android arm64 LE` (`Unsupported platform`) |
| 5. Real Cloudflare D1 / KV / Live Deployment | **NOT VERIFIED** | No live Cloudflare account/deploy executed in Phase 2.1 |

---

## Executed Commands & Results

### 1. TypeScript Typecheck (`pnpm typecheck`)
- **Command:** `cd /data/user/0/ai.antigem/files/home/projects/relaynest/backend && pnpm typecheck`
- **Result:** Exit code `0`, `0` errors.

### 2. Worker ESM Bundle Check (`esbuild`)
- **Command:** `esbuild src/index.ts --bundle --format=esm --platform=neutral --conditions=workerd,worker,browser --outfile="$TMPDIR/relaynest_bundle_check.mjs"`
- **Result:** Exit code `0`, `484.9 kb` in `55ms` (temporary output deleted immediately).

### 3. Automated Test Suite (`pnpm test` -> `vitest run`)
- **Total:** `6` test files passed (`6`), `25` tests passed (`25`), `0` failed, `0` skipped (`7.57s`).
- **Breakdown by File:**
  1. `tests/migrations.test.ts` (**2/2 passed**):
     - Fresh + idempotent seed execution of `0001_init.sql`, `0002_seed_defaults.sql`, `0003_circuit_window.sql`
     - `CHECK`, `FOREIGN KEY`, and `UNIQUE` constraints
  2. `tests/crypto-security.test.ts` (**5/5 passed**):
     - AES-256-GCM AAD encrypt/decrypt, v1->v2 rotation, tampered AAD/IV, missing key version
     - Non-reversible fingerprints, constant-time compare, log/object redaction
     - SSRF URL/IP/port/allowlist & blocked override headers
     - `rn_` vs `rna_` token isolation, deny-by-default CORS, pre-parse `413` body guards
     - Wrong AES key, invalid 16-byte IV length, modified auth tag, truncated ciphertext, non-JSON `Content-Type`, backup SSRF allowlist & `dry_run` FK checks
  3. `tests/adapters.test.ts` (**6/6 passed**):
     - OpenAI-Compatible, OpenRouter, Groq, Cerebras, Google Gemini, Generic HTTP adapters + SSE translators
  4. `tests/admin-crud.test.ts` (**1/1 passed**):
     - Health (`/health`, `/v1/health`, 503 degraded), session, providers (`GET/POST/PATCH/DELETE`, `/test`, `/remote-models`), credentials (`GET/POST/PATCH/DELETE`, `/test`), quotas, groups (`GET/POST/PATCH/DELETE`, floor enforcement), models (`GET/POST/PATCH/DELETE`, `/test`, `generic_http` schema), gateway keys (`GET/POST/rotate/revoke`), routing (`GET/PATCH`, platform cap), usage (`/summary`, `/events`), hosting (`/hosting`, `/refresh`), alerts (`GET/ack/resolve/thresholds`), settings (`GET/PATCH` valid + negative platform/allowlist validation), backup (`export`, `import` dry-run/live), audit, diagnostics
  5. `tests/routing-fallback.test.ts` (**6/6 passed**):
     - Error precedence (`404`/`400`/`503 free_only`/`503` cooldown), `max_tokens` conflict, `stream_options`
     - `429` fallback + cooldown, `401` `credential_invalid` + alert, non-retryable `400` stop, circuit breaker open
     - Streaming pre-first-byte fallback + mid-stream SSE `provider_error` without provider switch
     - Timeout precedence abort + fallback
     - `round_robin`, `least_recently_used`, `least_observed_usage`, `auto` deduplication, `fallback_enabled=false`
     - `circuit_window_seconds` expiry, atomic concurrent failures, half-open probe double cooldown, Gemini & Generic HTTP E2E via `/v1/chat/completions`
  6. `tests/rate-limit-and-budget.test.ts` (**5/5 passed**):
     - 100 concurrent requests vs `60/min` limit, 1 slot per request across 3 fallback attempts
     - D1 rate limiter fail-closed `503`, post-response D1 write resilience (`200`), KV outage fallback + warm KV 0-write behavior
     - Pre-auth admin 0-D1-write IP limiter + LRU cap + `admin:global` fail-closed `503`
     - `WriteStats` budget verification (`N=0..5`), cron retention & `gw_daily:`/`hosting_metrics` preservation
     - `security.d1_write_guard_enabled` shedding, `QuotaService` & `CronService` threshold alerts, `metrics.refresh_interval_seconds` cooldown, `scheduled()` entrypoint
