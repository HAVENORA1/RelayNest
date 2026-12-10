# RelayNest Phase 2.2 — Test & Verification Results

**Date:** 2026-12-10  
**Host Environment:** Termux Android (`android arm64 LE`), Node `v26.13.1`, pnpm `12.22.0`

---

## 1. Summary Matrix

| Check | Command | Result | Scope / Notes |
|---|---|---|---|
| TypeScript Typecheck | `pnpm typecheck` | **PASS (0 errors)** | Covers `src/**/*.ts`, `tests/**/*.ts`, `vitest.config.ts` |
| Node / `node:sqlite` Test Suite | `pnpm test` | **PASS (7 files, 32/32 tests)** | Local `SqliteD1Database` (`node:sqlite`), `MemoryKVNamespace`, mocked `fetch` |
| ESM Worker Bundle | `esbuild src/index.ts --bundle --format=esm --platform=neutral` | **PASS (`488.4kb`)** | Clean bundle in 64ms |
| Master Spec Integrity | `sha256sum docs/00-master-spec.md` | **PASS** | `cd563628a2f70467258a357a45fc02c19390159953bb8a6558793975471ef1ef` (unchanged) |
| Workerd Runtime Suite | `pnpm test:workers` | **NOT VERIFIED (Blocked on `android-arm64`)** | `Error: Unsupported platform: android arm64 LE` in `workerd@1.20260310.1` |
| Live Cloudflare D1 / KV / Rate Limiter | N/A | **NOT VERIFIED** | Requires Cloudflare account & deployment |

---

## 2. Node / `node:sqlite` Test Breakdown (`pnpm test`)

- `tests/adapters.test.ts` — **6 passed**
- `tests/migrations.test.ts` — **2 passed**
- `tests/crypto-security.test.ts` — **5 passed**
- `tests/admin-crud.test.ts` — **1 passed**
- `tests/rate-limit-and-budget.test.ts` — **5 passed**
- `tests/routing-fallback.test.ts` — **6 passed**
- `tests/phase22-hardening.test.ts` — **7 passed**:
  1. `validates every imported setting in BackupService during both dry-run and actual import`
  2. `enforces trust boundary on imported security.provider_host_allowlist unless explicitly authorized`
  3. `updates settings atomically and rolls back completely if validation or D1 batch fails`
  4. `hardens SSRF checks against trailing dots, octal/hex IPv4, single-label hosts, and overly broad wildcards`
  5. `verifies RATE_LIMITER binding, missing binding, and fail-open behavior with zero D1 writes`
  6. `handles streaming idle timeout, max duration, client disconnect, mid-stream failure, and no fallback after first byte`
  7. `verifies all 3 migrations, UPDATE RETURNING, UPSERT, batch atomicity, and retention locally in SQLite`

**Total Executed (Local Node/SQLite):** `32`  
**Passed:** `32`  
**Failed:** `0`

---

## 3. Workerd Verification (`pnpm test:workers`)

Executed `pnpm test:workers` (`vitest run -c vitest.workers.config.ts`) on `android arm64 LE`:

```text
Error: Unsupported platform: android arm64 LE
 ❯ pkgAndSubpathForCurrentPlatform node_modules/.pnpm/workerd@1.20260310.1/node_modules/workerd/lib/main.js:59:11
Test Files  no tests
Tests       no tests
Errors      1 error
```

To execute `pnpm test:workers` in a supported Linux environment, `.github/workflows/backend-ci.yml` (`ubuntu-latest`) is configured to run `pnpm typecheck`, `pnpm test`, `pnpm test:workers`, and `wrangler deploy --dry-run`.

---

## 4. Local SQLite vs Cloudflare D1 Distinction

- **Verified Locally (`node:sqlite`):** `0001_init.sql`, `0002_seed_defaults.sql` (idempotent re-run), `0003_circuit_window.sql` (`providers.last_failure_at`), `PRAGMA foreign_keys = ON`, `UPDATE ... RETURNING`, `ON CONFLICT ... DO UPDATE`, `D1Database.batch()` rollback on constraint violation, and `CronService.runHourly({ forceDailyRetention: true })`.
- **Not Verified on Live Cloudflare D1:** Actual Cloudflare D1 `rows_written` billing counters, edge SQLite latency, and live `PRAGMA foreign_keys` enforcement in production D1.
