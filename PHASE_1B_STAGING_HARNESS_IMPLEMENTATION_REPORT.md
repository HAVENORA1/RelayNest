# Phase 1B Staging Workflow — Safety Corrections & Verification Harness Implementation Report

- **Project:** RelayNest
- **Repository:** `HAVENORA1/RelayNest`
- **Task:** Phase 1B Staging Workflow — Safety Corrections & Verification Harness Implementation
- **Date:** 2026-12-11
- **Status:** Local implementation & local verification COMPLETE — Awaiting owner review (NOT pushed, NOT deployed, NO GitHub Actions executed, NO Cloudflare staging mutations).

---

## Part 1 — Owner Guide: Creating GitHub Environment `staging`

Before approving future Job A or Jobs B–F runs, the repository owner (`HAVENORA1`) should create the protected GitHub Environment in the repository UI as follows (verified via GitHub API that `environments` currently has `total_count: 0`):

1. Open **`https://github.com/HAVENORA1/RelayNest/settings/environments`**.
2. Click **New environment**.
3. Enter exact name: **`staging`** and click **Configure environment**.
4. Under **Deployment protection rules**:
   - Check **Required reviewers**.
   - Add **`HAVENORA1`** (`<= 6` reviewers) so every run of Jobs B–F pauses for explicit manual approval from `HAVENORA1`.
   - Leave **Prevent self-review** unchecked (since `HAVENORA1` is the sole repository owner).
5. Under **Deployment branches and tags**:
   - Optionally restrict deployments to selected branches and add **`main`** and **`verify/phase-1b-staging-harness`** (or keep default protected/selected rule matching your manual dispatch branch).
6. Click **Save protection rules**.
7. **Do NOT add any Cloudflare or provider secrets yet** (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `STAGING_CREDENTIAL_ENCRYPTION_KEY`, or `STAGING_TEST_*`) until authorized for live staging setup. Notice `.github/workflows/phase1b-staging-verify.yml` enforces `environment: staging` on **Jobs B, C, D, E, and F**.

---

## 1. Branch and Commit Details

| Item | Value |
| :--- | :--- |
| **Verification Branch** | `verify/phase-1b-staging-harness` (local branch only; NOT pushed) |
| **Immutable Base (`main`)** | `05890f7f34627d567445b689896aa5eb5e1e4243` |
| **Pinned Harness Code Commit SHA** | `4f97acb3dc9ae6eb330b4f9401304dc64a2474e6` |
| **Remote Push Status** | Not pushed to `origin` |
| **Merge Status** | Not merged into `main` |

Files added in harness code commit `4f97acb3dc9ae6eb330b4f9401304dc64a2474e6`:
- `.github/workflows/phase1b-staging-verify.yml`
- `backend/scripts/phase1b-staging/cli.ts`
- `backend/scripts/phase1b-staging/common.ts`
- `backend/scripts/phase1b-staging/job-c-admin.ts`
- `backend/scripts/phase1b-staging/job-d-provider.ts`
- `backend/scripts/phase1b-staging/job-e-d1-budget.ts`
- `backend/tests/phase1b-staging-harness.test.ts`

Document added after recording `4f97acb3dc9ae6eb330b4f9401304dc64a2474e6`:
- `PHASE_1B_STAGING_HARNESS_IMPLEMENTATION_REPORT.md`

---

## 2. Workflow Safety Corrections (`.github/workflows/phase1b-staging-verify.yml`)

All critical safety issues identified in `PHASE_1B_STAGING_WORKFLOW_DESIGN_REVIEW.md` have been corrected:

1. **Dual Checkout & Exact SHA Pinning (Part 3D):**
   - Runtime deployment and `wrangler` execution always check out `HAVENORA1/RelayNest` into `./backend-runtime` strictly pinned to `05890f7f34627d567445b689896aa5eb5e1e4243` (`inputs.approved_backend_sha`), verified fail-closed in Jobs A, B, C, D, E, and F.
   - Verification scripts are checked out separately into `./harness` from `inputs.approved_harness_sha`, requiring an exact 40-char lowercase hex SHA in `full_staging_verify` mode (and whenever supplied in `read_only_preflight`).
   - Before compiling or running harness scripts with Cloudflare credentials, Jobs A, C, D, and E verify:
     - `git -C harness rev-parse HEAD == inputs.approved_harness_sha`
     - `git -C harness merge-base --is-ancestor "$HARNESS_SHA" origin/verify/phase-1b-staging-harness`
     - `git -C harness diff --name-only 05890f7f34627d567445b689896aa5eb5e1e4243..$HARNESS_SHA` touches ONLY allowlisted harness paths (`.github/workflows/phase1b-staging-verify.yml`, `backend/scripts/phase1b-staging/**`, `backend/tests/phase1b-staging-harness.test.ts`, `PHASE_1B_STAGING_HARNESS_IMPLEMENTATION_REPORT.md`).
2. **Pre-Flight Gate Before Any Mutation (Part 6):**
   - Trigger remains `workflow_dispatch` only with `read_only_preflight` and `PREVIEW_ONLY` as defaults.
   - `full_staging_verify` requires `confirm_staging_deploy == 'CONFIRM_STAGING_ONLY'`, `preflight_ok == 'true'`, `migrations_clean == 'true'`, `harness_verified == 'true'`, and GitHub `environment: staging` manual reviewer approval.
   - Job B also validates that `mock_provider_base_url` starts with `https://` before touching any secret or deploying.
3. **Zero Production Risk & Isolated Workflow:**
   - `--env staging` and staging resource constants (`relaynest-staging`, `relaynest-db-staging` / `fa9d6e73-3dd8-401d-84df-969e2a84912e`, KV `da6b62e6f1d946bd95a5526730ad1541`) are strictly asserted.
   - `.github/workflows/staging-verify.yml` remains completely untouched.

---

## 3. Encryption Key Lifecycle (Part 3A)

- `CREDENTIAL_ENCRYPTION_KEY` is **never rotated** between Jobs B, C, D, E, and F.
- Job A exports `existing_credentials_count` (`SELECT COUNT(*) FROM credentials`) and `encryption_key_present` (checking secret names only via Cloudflare API).
- Job B enforces fail-closed pre-checks before touching `CREDENTIAL_ENCRYPTION_KEY`:
  - If `existing_credentials_count != "0"`, Job B **STOPS (`exit 1`)** — existing staging credentials are never put at risk of decryption failure or silent overwrite without verified compatibility and data state.
  - When `existing_credentials_count == "0"`, Job B validates `secrets.STAGING_CREDENTIAL_ENCRYPTION_KEY` (non-empty and decodes from base64 to exact 32 bytes for AES-256-GCM, masked with `::add-mask::`) and applies that single lifecycle key **once** to `CREDENTIAL_ENCRYPTION_KEY` on `--env staging`.
- **Jobs C, D, E, and F never read or modify `CREDENTIAL_ENCRYPTION_KEY`** (Job F explicitly scrambles only `OWNER_ADMIN_TOKEN_HASH`).

---

## 4. Admin Token Cleanup Lifecycle (Part 3B)

- Each active job (`job_b_deploy_staging`, `job_c_admin_api_tests`, `job_d_provider_tests`, `job_e_d1_budget_tests`) generates its own runner-local `EPHEM_ADMIN` (`rna_<48 hex>`) and `EPHEM_HASH` (`sha256`), masks both with `::add-mask::`, and never exports `EPHEM_ADMIN` via job outputs.
- **Defense-in-depth cleanup regardless of failure or cancellation:**
  1. `ADMIN_HASH_TOUCHED=true` is written to `$GITHUB_ENV` **before** calling `wrangler secret put OWNER_ADMIN_TOKEN_HASH --env staging`.
  2. Each step registers a bash `trap 'invalidate_admin_token' EXIT` scrambling `OWNER_ADMIN_TOKEN_HASH` with a fresh unprinted random 64-hex hash.
  3. Each job (`B`, `C`, `D`, `E`) includes a dedicated `if: always() && env.ADMIN_HASH_TOUCHED == 'true'` step that scrambles `OWNER_ADMIN_TOKEN_HASH` again if secret update succeeded before deploy failed, deploy succeeded before smoke test failed, Job C/D/E failed, or the job was cancelled.
  4. `job_f_post_run_lockdown` uses `if: always() && needs.job_a_read_only_preflight.outputs.preflight_ok == 'true' && inputs.mode == 'full_staging_verify' && inputs.confirm_staging_deploy == 'CONFIRM_STAGING_ONLY' && needs.job_b_deploy_staging.result != 'skipped'`, so even if Job B failed or the workflow was cancelled mid-run, Job F scrambles `OWNER_ADMIN_TOKEN_HASH` (never `CREDENTIAL_ENCRYPTION_KEY`) and audits D1 parity.

---

## 5. Job A Fail-Closed Verification (Part 3C)

Every fail-open pattern was removed from `job_a_read_only_preflight`:
- **Cloudflare account identity:** `curl -sf` + Node check verifying `res.success` and `res.result.id == CLOUDFLARE_ACCOUNT_ID`.
- **Staging D1 database:** `curl -sf` verifying `uuid == fa9d6e73-3dd8-401d-84df-969e2a84912e` and `name == relaynest-db-staging`.
- **Staging KV namespace:** Paginated `curl -sf` across all pages verifying `EXPECTED_KV_ID == da6b62e6f1d946bd95a5526730ad1541`.
- **Worker deployments inspection:** `pnpm exec wrangler deployments list --env staging` runs **without `|| true`** — any inspection failure fails Job A.
- **Worker secret-names inspection:** `curl -sf` to `/workers/scripts/relaynest-staging/secrets` runs **without `|| echo '{"result":[]}'`**; prints secret names/types only and exports `encryption_key_present`.
- **Migrations cleanliness gate:** `wrangler d1 migrations list` fails on `Migrations to be applied` or missing `No migrations to be applied`, AND direct SQL inspection of `d1_migrations` confirms exact match with `['0001_init.sql', '0002_seed_defaults.sql', '0003_circuit_window.sql', '0004_d1_write_budget.sql']`. Only then is `migrations_clean=true` exported, blocking Job B otherwise.

---

## 6. Job C / D / E Script Inventory (Part 4)

All scripts live in `backend/scripts/phase1b-staging/` and compile standalone via `backend-runtime/backend/node_modules/.bin/tsc` (`--module commonjs --moduleResolution node --target ES2022 --strict --noUncheckedIndexedAccess`) with zero edits to `package.json`, `pnpm-lock.yaml`, or `tsconfig.json`:

| File | Responsibility |
| :--- | :--- |
| `backend/scripts/phase1b-staging/cli.ts` | Entrypoint reading runner env vars (`STAGING_HARNESS_JOB=c|d|e`), constructing `PacedAdminClient` + `createWranglerD1Executor` (`RUNTIME_BACKEND_DIR`), masking secrets on error logs (`redactSecrets`), setting exit code `1` on failure. |
| `backend/scripts/phase1b-staging/common.ts` | `PacedAdminClient` (`2200ms` min pacing, bounded `429` retry-after backoff), `createWranglerD1Executor` (async `node:child_process` `execFile` + CF D1 UUID verification), `redactSecrets`, `assertSafeId`, `assertSafeUtcDate`, `deleteRowsByExactIds`, `CleanupTracker` (settings/routing/budget snapshotting, `10`-field `RoutingUpdateSchema` filtering, ID-scoped discovery & error-collecting `cleanupAll()`), and `verifyLiveStagingPreflightGate`. |
| `backend/scripts/phase1b-staging/job-c-admin.ts` | Executes `/health`, optional temporary `security.provider_host_allowlist` extension (restored in `finally`), `GET /admin/v1/usage/summary?since=` across all 4 `group_by` modes, `GET /admin/v1/requests` filters + `422` + cursor pagination, composite `(created_at, id)` tie pagination on `/usage/events` and `/audit` + `422` malformed cursor, `PATCH /admin/v1/keys/:id` + revoked key `409`, `last_failure_at` + `POST /admin/v1/providers/:id/reset-health`, non-mutating `generic_http` `/test`, and `GET /admin/v1/hosting` (`worker_subrequests_daily`), all inside `try/finally -> cleanupAll()`. |
| `backend/scripts/phase1b-staging/job-d-provider.ts` | Enforces HTTPS port-443 `mockBaseUrl`, snapshots & temporarily extends `security.provider_host_allowlist` and routing policy, exercises mock `/s/401`, `/s/403-json`, `/s/403-waf`, `/s/429` (`Retry-After: 45`), `/s/503`, `/s/timeout`, `https://nonexistent-p1b-probe.invalid` (`network_error`), circuit breaker open + P2 fallback + reset + SSE stream, plus optional disposable keys (`STAGING_TEST_*`) skipping absent keys explicitly, inside `try/finally -> cleanupAll()`. |
| `backend/scripts/phase1b-staging/job-e-d1-budget.ts` | Enforces HTTPS port-443 `mockBaseUrl`, aborts fail-closed if today's `observed_writes >= 50000`, snapshots `settings`, `routing`, and exact today `d1_write_budget_daily` row, temporarily enables guard with `plan.d1.rows_written_per_day = 200`, tests `E1` single-attempt reservation/reconcile, `E2` multi-attempt accounting, `E3` SSE upgrade & async `waitUntil`-aware reconcile poll + heartbeat lease SQL probe, `E4` expired-vs-active recovery on synthetic date `1999-12-10`, and `E5` `99.5%` hard-stop (`observed_writes = 199`) -> HTTP `503` + `Retry-After` + zero post-stop D1 writes, inside `try/finally -> cleanupAll()`. |
| `backend/tests/phase1b-staging-harness.test.ts` | Local Vitest regression suite testing safety guards, preflight gate, secret redaction, fail-loud cleanup errors, Job C full run + zero row leak, Job D HTTPS-443 validation + mock matrix + mid-run abort cleanup + exact restore, and Job E quota pre-check + full budget matrix + exact restore against real `createApp()` and `SqliteD1Database`. |

---

## 7. Script Test Results (Local Tests Only)

Executed in `/projects/relaynest-backend/backend` **after final code and test edits** (`NODE_ENV`/local Vitest + TypeScript CLI only; **zero** live Cloudflare / Staging / GitHub Actions executions):

| Check | Exact Command | Result |
| :--- | :--- | :--- |
| **Standalone Workflow Harness Compile** | `./node_modules/.bin/tsc scripts/phase1b-staging/*.ts --outDir "$SCRATCH" --rootDir scripts/phase1b-staging --module commonjs --moduleResolution node --target ES2022 --strict --noUncheckedIndexedAccess --esModuleInterop --skipLibCheck` | **PASS** (0 errors; emitted `cli.js`, `common.js`, `job-c-admin.js`, `job-d-provider.js`, `job-e-d1-budget.js`) |
| **Backend & Test TypeScript Typecheck** | `pnpm typecheck` (`tsc -p tsconfig.json --noEmit && tsc -p tsconfig.test.json --noEmit`) | **PASS** (0 errors) |
| **Full Backend Unit & Harness Suite** | `pnpm test` (`vitest run`) | **PASS** (**11/11** test files, **61/61** tests passed — **53** existing backend tests + **8** new tests in `tests/phase1b-staging-harness.test.ts`; 0 skipped, 0 failed) |
| **Workerd / Live Staging Runs** | Not executed | **NOT RUN** (prohibited locally/per task scope) |

Integration testing against `createApp()` also caught and resolved three real defects before completion:
1. `CleanupTracker.trackRoutingSnapshot()` now extracts only the exact 10 fields accepted by strict `RoutingUpdateSchema` (omitting `id`, `retry_policy`, `updated_at`), eliminating `HTTP 422` during routing restore.
2. `job-e-d1-budget.ts` polls briefly (`8 x 250ms`) for `d1_write_reservations.status = 'reconciled'` after SSE `[DONE]`, preventing false negatives when `ctx.waitUntil()` finalizes asynchronously right after stream close.
3. `job-e-d1-budget.ts` enforces port `443` consistency on `mockBaseUrl`, and `job-c-admin.ts` temporarily extends `security.provider_host_allowlist` when non-empty on staging and restores it on cleanup.

---

## 8. D1 Cleanup Safety Review (Part 5 & Cleanup Design)

- **Zero Broad Deletes:** `deleteRowsByExactIds()` strictly checks `ALLOWED_DELETE_TABLES` (`providers`, `credentials`, `fallback_groups`, `models`, `gateway_clients`, `gateway_requests`, `usage_events`, `alert_events`, `audit_events`, `hosting_metrics`, `d1_write_reservations`), validates every ID against `SAFE_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/`, rejects wildcards/SQL metacharacters, and deletes in FK-safe order (`models -> credentials -> groups -> providers -> gateway_clients -> usage_events -> gateway_requests -> alert_events -> audit_events -> hosting_metrics -> d1_write_reservations`) in chunks of 50.
- **Usage Daily Composite Key Scoping:** `usage_daily` rows are tracked by exact `(date, provider_id, credential_id)` tuples (including synthetic `1999-12-01` / `1999-12-10` dates and discovered events generated during gateway tests).
- **Synthetic D1 Budget Protection:**
  - Pre-check aborts fail-closed if today's `observed_writes >= 50,000`.
  - Temporary `plan.d1.rows_written_per_day` is lowered synthetically to `200` so real 100k account write quota can never be exhausted.
  - `trackSyntheticBudgetDate()` rejects any date `>= '2020-01-01'` (heartbeat/recovery test rows strictly target `1999-12-10`).
  - Today's exact `d1_write_budget_daily` row (`reserved_writes`, `observed_writes`, `estimated_writes`, `highest_stage_alert`, `updated_at`) is snapshotted before Job E and restored (`UPDATE` or `DELETE` if absent) in `finally`.
- **Settings & Routing Restoration:** Exact snapshotted `settings` keys (`security.d1_write_guard_enabled`, `security.provider_host_allowlist`, `plan.d1`, `gateway.default_rate_limit_per_min`, `admin.default_rate_limit_per_min`) and `routing_policies` fields are restored in `finally`.
- **Fail-Loud Cleanup:** `CleanupTracker.cleanupAll()` runs every cleanup step independently, collects all step errors (redacting secrets), and throws if any deletion or restoration fails so staging pollution is never silently ignored.
- **Post-Run Audit:** Job F verifies `baseline_settings_json` equality and `baseline_counts_json` parity across all monitored tables.

---

## 9. Exact Verification Harness SHA

- **Approved Runnable Harness SHA (`approved_harness_sha`):** `4f97acb3dc9ae6eb330b4f9401304dc64a2474e6`
  - Branch: `verify/phase-1b-staging-harness`
  - Parent: `05890f7f34627d567445b689896aa5eb5e1e4243` (`main`)
  - Contains the complete workflow, TypeScript runner modules, and regression tests verified above.

---

## 10. Remaining Risks

1. **Unverified Live Linux / Cloudflare Execution:** Because GitHub Actions execution, staging Worker deployment, secret updates, and live D1/provider calls were strictly prohibited in this task, end-to-end execution against real `wrangler` CLI on `ubuntu-latest` and real Cloudflare REST APIs remains to be tested once Job A is explicitly authorized by the owner.
2. **External Mock Origin Prerequisite:** Before running `full_staging_verify`, the owner must deploy/provide an HTTPS port-443 mock origin (`mock_provider_base_url`) supporting `/s/ok`, `/s/sse`, `/s/401`, `/s/403-json`, `/s/403-waf`, `/s/429` (`Retry-After: 45`), `/s/503`, and `/s/timeout`.
3. **Hard Abrupt Cancellation (`SIGKILL`):** If a runner process is abruptly killed mid-flight (`SIGKILL`/cancel timeout) while Node is creating test data, bash `trap` + per-job `if: always()` + Job F will still scramble `OWNER_ADMIN_TOKEN_HASH` and detect table/settings drift in Job F, but `_p1b_` probe rows created before cancellation would remain isolated on staging until cleaned up explicitly.
4. **Sequential `PacedAdminClient` Duration:** With `minIntervalMs: 2200`, Jobs C (~30 admin calls) and D (~40 admin calls) stay comfortably within `[env.staging.ratelimits]` (`limit = 5, period = 10`), taking ~2–3 minutes total when run live.
5. **Untracked Earlier Reports in Local Working Directory:** Earlier audit markdown files (`PHASE_1B_CI_VERIFICATION_REPORT.md`, `PHASE_1B_STAGING_PREFLIGHT_AUDIT.md`, `PHASE_1B_STAGING_WORKFLOW_DESIGN_REVIEW.md`) exist untracked in the local workspace root and were deliberately excluded from `verify/phase-1b-staging-harness` to preserve the strict path-scope allowlist.

---

## 11. Confirmation `main` and Frozen Baselines Are Unchanged

Confirmed against local Git state and repository files:
- Local `main` == `05890f7f34627d567445b689896aa5eb5e1e4243` (identical to `origin/main`).
- `backend/src/**`: **0 files modified**.
- `backend/migrations/**`: Only `0001_init.sql`, `0002_seed_defaults.sql`, `0003_circuit_window.sql`, `0004_d1_write_budget.sql` exist (`0005_accounts.sql` does NOT exist).
- `docs/00-master-spec.md`: Unchanged (`sha256`: `cd563628a2f70467258a357a45fc02c19390159953bb8a6558793975471ef1ef`).
- `.github/workflows/staging-verify.yml` and `.github/workflows/backend-ci.yml`: Unchanged.
- `HAVENORA1/Tikala` / Flutter application: Untouched.
- Cloudflare Workers / Staging D1 / Staging KV / GitHub Secrets / GitHub Actions: Zero executions and zero mutations performed.
