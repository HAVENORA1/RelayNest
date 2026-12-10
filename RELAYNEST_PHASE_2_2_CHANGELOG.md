# RelayNest Phase 2.2 — Changelog

**Date:** 2026-12-10  
**Scope:** Independent Review Remediation (Backend hardening, streaming fixes, workerd CI setup, regression tests, documentation). No Phase 3 code written.

## Modified Files

| File | Summary of Change |
|---|---|
| `backend/src/repositories/settings.repository.ts` | Added `setJsonBatch()` using `D1Database.batch()` for atomic multi-key settings writes. |
| `backend/src/services/settings.service.ts` | Made `validateSettingValue()` public with `overrides` + `allowBackupKeys` (`alerts.thresholds`, `backup.schema_version`); tightened wildcard allowlist check (`*.example.com` required, `*.com` rejected); updated `updateSettings()` to validate all keys first and persist atomically via `setJsonBatch()`. |
| `backend/src/services/backup.service.ts` | Validated all imported settings (including `alerts.thresholds`) during both `dry_run=true` and `dry_run=false`; enforced `403 forbidden` trust boundary when `security.provider_host_allowlist` differs from D1 unless `allowAllowlistChange=true`; validated providers against active policy unless explicitly authorized. |
| `backend/src/routes/admin/backup.routes.ts` | Parsed `allow_allowlist_change=true|1` query parameter and passed `{ allowAllowlistChange }` to `BackupService.importNonSecret()`. |
| `backend/src/container.ts` | Passed `settings` (`SettingsService`) into `BackupService` constructor. |
| `backend/src/utils/ssrf.ts` | Normalized trailing dots (`localhost.`, `metadata.google.internal.`), blocked octal/hex/shortened IPv4 forms (`0x7f.0.0.1`, `0177.0.0.1`, `127.1`), blocked single-label internal hostnames in production, and documented Workers `fetch()` DNS rebinding limitation. |
| `backend/src/services/rate-limit.service.ts` | Hardened `env.RATE_LIMITER.limit()` check (`edgeRes && edgeRes.success === false`). |
| `backend/src/services/execution.service.ts` | Fixed streaming error pipeline so timeout/error SSE events write directly to downstream `output.writable` (never re-parsed by `translator.writable`), wired `preStreamController.signal` to cancel `reader.read()` before first byte, and suppressed misleading timeout SSE events on `client_disconnected`. |
| `backend/package.json` | Added `wrangler` (`^4.172.1`) and `@cloudflare/vitest-pool-workers` (`^0.12.21`) to `devDependencies`. |
| `backend/pnpm-lock.yaml` | Updated lockfile for `wrangler` and `@cloudflare/vitest-pool-workers`. |
| `backend/vitest.config.ts` | Excluded `tests/workers/**` from Node Vitest run. |
| `backend/vitest.workers.config.ts` | Configured `defineWorkersConfig` targeting `tests/workers/**/*.test.ts` with `wrangler.toml`. |
| `backend/README.md` | Documented Phase 2.2 backup trust boundary, atomic settings, SSRF/DNS limitations, `RATE_LIMITER` fail-open behavior, and Linux `workerd` CI setup. |
| `PROGRESS.md` | Recorded Phase 2.2 remediation summary and verification results. |

## Added Files

| File | Purpose |
|---|---|
| `backend/tests/phase22-hardening.test.ts` | 7 comprehensive Phase 2.2 regression & integration tests (backup settings validation, allowlist trust boundary, atomic settings rollback, SSRF hardening, `RATE_LIMITER` fail-open, streaming timeouts/abort/mid-stream error/no fallback, D1 SQLite migrations/constraints/retention). |
| `backend/tests/workers/workerd-smoke.test.ts` | Workers runtime smoke tests (`/health` fetch + Web Crypto AES-256-GCM) for Linux `workerd` CI. |
| `.github/workflows/backend-ci.yml` | Linux GitHub Actions workflow running `pnpm typecheck`, `pnpm test`, `pnpm test:workers`, and `wrangler deploy --dry-run`. |
| `backend/tests/helpers/d1-sqlite.ts` | Added `PRAGMA` classification as read query in test harness. |
| `RELAYNEST_PHASE_2_2_FINAL_REPORT.md` | Phase 2.2 final remediation report. |
| `RELAYNEST_PHASE_2_2_CHANGELOG.md` | Phase 2.2 file-level changelog. |
| `RELAYNEST_PHASE_2_2_TEST_RESULTS.md` | Phase 2.2 test & verification output record. |
