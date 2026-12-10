# RelayNest Phase 2.3 — Test & Clean-Checkout Results

**Date:** 2026-12-10  
**Node Version:** `v26.13.1`  
**pnpm Version:** `12.22.0`  
**Host Platform:** Termux Android (`android arm64 LE`)

---

## 1. Local Workspace Verification

- **Typecheck (`pnpm typecheck`):** **PASS** (`0` errors across `tsconfig.json` and `tsconfig.test.json`)
- **Test Suite (`pnpm test`):** **PASS — 8 test files passed (8), 35 tests passed (35), 0 failed, 0 skipped**
  - `tests/adapters.test.ts` — 6 passed
  - `tests/migrations.test.ts` — 2 passed
  - `tests/crypto-security.test.ts` — 5 passed
  - `tests/admin-crud.test.ts` — 1 passed
  - `tests/rate-limit-and-budget.test.ts` — 5 passed
  - `tests/routing-fallback.test.ts` — 6 passed
  - `tests/phase22-hardening.test.ts` — 7 passed
  - `tests/phase23-regression.test.ts` — 3 passed
- **Master Spec Integrity (`sha256sum docs/00-master-spec.md`):** `cd563628a2f70467258a357a45fc02c19390159953bb8a6558793975471ef1ef` (unchanged)

---

## 2. Workerd & GitHub Actions CI Status

- **`pnpm test:workers` (local `android arm64 LE`):** **NOT VERIFIED** (`Error: Unsupported platform: android arm64 LE` in `workerd@1.20260310.1`).
- **Linux GitHub Actions CI (`.github/workflows/backend-ci.yml`):** **NOT VERIFIED** — workflow file is committed in the local repository, but pushing `.github/workflows/backend-ci.yml` via the provided PAT was rejected by GitHub (`refusing to allow a Personal Access Token to create or update workflow .github/workflows/backend-ci.yml without workflow scope`). No GitHub Actions run URL exists yet.

---

## 3. Live Cloudflare D1 / KV Verification

- **Status:** **NOT VERIFIED** (no live Cloudflare credentials/environment configured).
