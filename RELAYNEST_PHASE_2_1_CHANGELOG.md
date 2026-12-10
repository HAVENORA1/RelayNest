# RelayNest — Phase 2.1 Changelog

**Date:** `2026-12-10`  
**Scope:** Phase 2.1 Backend Hardening, Bug Fixes, Security Audit & Testing (`backend/`, `backend/README.md`, `PROGRESS.md`).  
**Restriction:** Phase 3 (`mobile/`, deployment) NOT started; `docs/00-master-spec.md` NOT modified.

---

## Summary of Changes

### 1. Database Migration
- **Added `backend/migrations/0003_circuit_window.sql`**:
  - Adds `last_failure_at INTEGER` to `providers` so `routing_policies.circuit_window_seconds` is enforced atomically in D1 SQL without breaking `0001_init.sql` or `0002_seed_defaults.sql`.

### 2. Security Hardening
- **`backend/src/utils/crypto.ts` (`decryptAesGcm`)**:
  - Enforces strict 12-byte IV (`iv.length !== 12`) and minimum 16-byte GCM auth-tag ciphertext length (`ciphertext.length < 16`) before `crypto.subtle.decrypt`.
- **`backend/src/middleware/validation.middleware.ts` (`readBoundedJsonBody`)**:
  - Enforces `Content-Type` (`application/json` or `+json` subtype) when `Content-Type` header is present, rejecting non-JSON content types with `400 invalid_request`.
- **`backend/src/services/backup.service.ts` (`importNonSecret`)**:
  - Loads `security.provider_host_allowlist` (from payload settings or existing D1 settings) and enforces it in `validateProviderUrl`.
  - Validates `custom_header` (`auth_header_name` required), `request_path` leading `/`, `extra_headers_json` object structure, `model` group capability floor (`checkModelSatisfiesGroupFloor`), and `generic_http` mapping (`GenericHttpMappingSchema`).
  - Validates foreign keys (`provider_id`, `group_id`) against both imported entities and existing D1 rows even when `dry_run=true`.
  - Enforces `platform.max_request_duration_ms` cap on imported `routing_policy.request_timeout_ms`.
  - Executes `routing_policy` update inside the same `this.db.batch(statements)` as providers, groups, models, and settings for atomic all-or-nothing import.
- **`backend/src/services/settings.service.ts` (`validateSettingValue`)**:
  - Added strict per-key type, integer range, boolean, string-array, and object validation for all **27** keys in `ALLOWED_EDITABLE_SETTING_KEYS`, including `platform.max_request_duration_ms` (`5000..120000` or `null`), `platform.max_stream_duration_ms` (`60000..600000` or `null`), `plan.*`, and `security.provider_host_allowlist`.

### 3. Routing, Circuit Breaker & Monitoring Fixes
- **`backend/src/repositories/providers.repository.ts` & `backend/src/services/fallback.service.ts`**:
  - Added `recordFailureAtomic` and `resetHealthOnSuccess` on `ProvidersRepository`.
  - Uses a single atomic `UPDATE providers ... RETURNING` statement to expire stale failure counts outside `circuit_window_seconds`, prevent lost increments under concurrent failures, open `circuit_open_until` at threshold, and apply `2x` cooldown on failed half-open probes (`wasHalfOpenProbe`).
- **`backend/src/services/quota.service.ts`, `backend/src/services/cron.service.ts`, `backend/src/container.ts`**:
  - Wired `security.d1_write_guard_enabled` (`shouldShedTelemetry` in `container.ts`): when enabled and estimated daily D1 writes reach `>= 90%` of `plan.d1.rows_written_per_day`, sheds non-critical `quota_snapshots` writes and raises a deduped `hosting_threshold` emergency alert.
  - Wired `AlertsService.evaluatePercentageThreshold` into `QuotaService.saveSnapshots` (`usage_threshold` on real provider quota limits) and `CronService.runHourly` (`hosting_threshold` on fresh, non-stale `cloudflare_reported` worker requests).
- **`backend/src/services/hosting-metrics.service.ts` (`refreshFromCloudflareAnalytics`)**:
  - Wired `metrics.refresh_interval_seconds` cooldown check so duplicate calls within the configured interval skip redundant Cloudflare Analytics API fetches unless `force: true`.
- **`backend/src/routes/admin/dashboard.routes.ts`**:
  - Aligned fallback `metrics.local_stale_after_seconds` default from `3600` to `120` to match `0002_seed_defaults.sql` and `HostingMetricsService`.

### 4. Tests & Documentation
- Expanded `backend/tests/crypto-security.test.ts`, `backend/tests/admin-crud.test.ts`, `backend/tests/routing-fallback.test.ts`, and `backend/tests/rate-limit-and-budget.test.ts` (**6 test files, 25/25 tests passing** locally via `node:sqlite`).
- Updated `backend/README.md` and `PROGRESS.md` with exact Phase 2.1 status and remaining `workerd`/Cloudflare verification blockers.
