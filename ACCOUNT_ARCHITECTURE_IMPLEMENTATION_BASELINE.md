# RelayNest — Account Architecture Implementation Baseline (Stage 0)

- **Date:** 2026-12-13
- **Authoritative Spec:** `ACCOUNT_ARCHITECTURE_PHASE_A_DESIGN.md` (Revision 6 + Phase 0 Reconciliation)
- **Baseline Verification:** Local `pnpm typecheck` PASS; `pnpm test` PASS (`10/10` files, `53/53` tests on `origin/main`)

---

## 1. Verified Repository & Branch State

| Repository | Local Workspace Path | Branch | Base / HEAD Commit SHA | Working Tree |
|---|---|---|---|---|
| **Backend (`HAVENORA1/RelayNest`)** | `/data/user/0/ai.antigem/files/home/projects/relaynest-backend` | `feat/account-architecture` | `cb7f8b8370bd6db4b2476309314f5c4c9bfedca2` (`origin/main`; frozen runtime `05890f7f34627d567445b689896aa5eb5e1e4243`) | Clean at start *(separate `fix/phase-1b-safety-review-blockers` @ `79c8c864` untouched)* |
| **Android (`HAVENORA1/Tikala`)** | `/data/user/0/ai.antigem/files/home/projects/relaynest-mobile` | `feat/account-architecture` | `8e9979af99308d2d123fa9ed6cb1a96627a9fc31` (`origin/main`; Flutter code `3c0123808dd15e8a34b7328fc5ee1b2db7e05930`) | Clean at start |

- **Environment Constraint:** Termux Android ARM64 supports `node` (`v26.13.1`), `pnpm` (`12.22.0`), `git`, and `gh`. Native `workerd` (`Unsupported platform: android arm64 LE`) and `flutter`/`dart` (`NOT_FOUND`) execute via GitHub Actions Linux CI on feature branch / Draft PR checks without merging to `main`.

---

## 2. Existing Relevant Schema & API Behavior

- **Migrations (`backend/migrations/`):** `0001_init.sql` (16 tables), `0002_seed_defaults.sql` (`routing_policies` row `'default'` w/ `free_only = 1`, `max_total_attempts = 3`, `max_per_provider_attempts = 1`; `29` `settings` keys), `0003_circuit_window.sql` (`providers.last_failure_at`), `0004_d1_write_budget.sql` (`d1_write_budget_daily`, `d1_write_reservations`). Total: `18` tables; `0005_accounts.sql` does not yet exist.
- **Encryption Boundary (`backend/src/services/encryption.service.ts:22-24`):**
  `EncryptionService.buildAad(providerId, credentialId)` computes `relaynest:credential:${providerId}:${credentialId}`. Because `accountId` is NOT part of AAD, existing AES-256-GCM ciphertexts remain decryptable across `0005_accounts.sql` legacy backfill and same-provider account reassignment without re-encryption.
- **Cascade Deletion (`backend/src/repositories/providers.repository.ts:282-290`):** Currently deletes `models` -> `credentials` -> `providers` inside one `db.batch()`. Once `credentials.account_id` enforces `REFERENCES accounts(id) ON DELETE RESTRICT`, deletion order MUST be `models` -> `credentials` -> `accounts` -> `providers`.
- **Phase 1B Correctness Baseline (`05890f7f` already on `main`):**
  - `POST /admin/v1/providers/:id/reset-health`, `ProviderDto.last_failure_at`, non-mutating `generic_http` `/test`, granular `POST /admin/v1/credentials/:id/test` (`supported`, `outcome`, `provider_status`, `retry_after_seconds`, preserving `'invalid'` on transient failures), `PATCH /admin/v1/keys/:id`, `GET /admin/v1/requests`, composite `(created_at, id)` cursors, `?since=` across all 4 `usage/summary` groupings, and `HostingReport.worker_subrequests_daily`.
- **Flutter Stages 0–4 (`HAVENORA1/Tikala` @ `8e9979af`):** Implements `ConnectScreen`, `DashboardScreen`, `ApiKeysScreen`, `ProvidersScreen`/`Details`/`Form`, and `CredentialsScreen`/`Details`/`Form` + `GET /admin/v1/quotas`. Lags slightly behind `05890f7f` (`PATCH /keys/:id`, `POST /providers/:id/reset-health`, `remote-models`, `last_failure_at`, `worker_subrequests_daily`) and lacks `Stages 5–7` (Groups, Models, Routing Policy, Usage/Requests/Hosting Refresh/Alerts Ack/Audit details, Settings/Backup/Diagnostics, Release Signing).

---

## 3. Confirmed Owner Decisions

1. Each legacy credential gets its own isolated synthetic Account (`id = 'acct_leg_' || c.id`, `label = 'Legacy account ' || ROW_NUMBER() OVER (...) || ' (' || substr(c.label, 1, 48) || ')'`), **never** merged.
2. `max_per_provider_attempts` allowed range raised from `1..2` to **`1..5`**; existing and seeded default stays **`1`**.
3. Encryption AAD remains `relaynest:credential:${providerId}:${credentialId}` so ciphertexts never break on backfill or same-provider reassignment.
4. Preserve committed `0004_d1_write_budget.sql` (`d1_write_budget_daily` + `d1_write_reservations`) untouched; name the Account Architecture migration **`0005_accounts.sql`**.
5. Preserve all non-negotiable security & product boundaries (`rna_` constant-time owner auth, `rn_` one-time reveal keys, `free_only = 1` default, AES-256-GCM credentials, `FLAG_SECURE`, Android Keystore `allowBackup=false`, no chat/playground/multi-user/Flutter Web).

---

## 4. Reconciled Conflicts Between Design Docs & `origin/main` Code

1. **Phase 1B APIs (`05890f7f`) Already Merged on `main`:**
   - Phase A Rev 6's `POST /providers/:id/test` & `POST /credentials/:id/test` 9-case matrix must preserve Phase 1B's response shape (`ok`, `supported`, `outcome`, `latency_ms`, `message`, `provider_status?`, `retry_after_seconds?`, `credential_id`/`credential`) and Phase 1B's `generic_http` non-mutation guarantees (`supported: false, outcome: 'unsupported'`), plus preserve `cred.health_status === 'invalid'` on transient failures.
2. **`0004_d1_write_budget.sql` & 5 `d1-write-accounting.ts` Discrepancies:**
   - Rev 6's `res_b0`/`res_b1` column draft is superseded by committed `0004_d1_write_budget.sql`.
   - Before enabling `accountsSchemaActive = true` in `d1-write-accounting.ts`, fix the 5 reconciled items (`ACCOUNT_ARCHITECTURE_PHASE_A_DESIGN.md` §5.5):
     (a) `winAttemptMax` = `38` (`2` lease + `2` cold cred/acct touches + `5` recoveries + `8` `usage_events` + `5` `usage_daily` + `quotaMax * 4` quotas + `quotaMax * 4` alerts);
     (b) add `model_account_eligibility` (`PK(model_id, account_id)` + `idx_mae_account` = `3` B-trees/row) to `TABLE_INDEX_SPECS`;
     (c) ensure `stage >= 98` still reserves SSE heartbeat writes (`computeMaxHeartbeatWrites`) when `isStreaming: true`;
     (d) verify `N = 0` (`10 + 9` ledger) & `0005_accounts.sql` ledger constants (`reserveCost = 6`, `reconcileCost = 3`);
     (e) memoize `settings.listAll()` per `SettingsService` instance so gateway/rate-limit/budget checks execute `1` `SELECT * FROM settings` per request instead of `12+` per-key queries (staying comfortably `<= 25` Metric A D1 API calls per invocation).
3. **Metric B (`totalChanges <= 2 + attempts*4 + 2` in `tests/rate-limit-and-budget.test.ts:333`) vs Account State:**
   - Under `0001..0004`, each `503` attempt updated `cred` (`1`) + `prov` (`1`) + `usage_events` (`1`) + `usage_daily` (`1`) = `4` changes (`2 + 5 * 4 + 2 = 24`).
   - Under Account Architecture (`0005_accounts.sql`), a **multi-account** provider attempt (`total_capable >= 2`) leaves `providers` UNTOUCHED and updates `cred` (`1`) + `acct` (`1`) + `usage_events` (`1`) + `usage_daily` (`1`) = **`4` changes/attempt** (`<= 2 + attempts * 4 + 2`), whereas a **single-account** provider attempt (`total_capable === 1`) mirrors failures to `providers`, yielding **`5` changes/attempt** (`<= 2 + attempts * 5 + 2`, within Rev 6 §5.4 Metric B max `45/47`). `rate-limit-and-budget.test.ts` will verify both multi-account (`<= 2 + attempts * 4 + 2`) and single-account (`<= 2 + attempts * 5 + 2`) Metric B bounds alongside Metric A (`<= 25`) and Metric C (`rows_written <= W_max(N)`).
4. **D1 Framework Migration Guarantee (`0005_accounts.sql`):**
   - Because SQLite lacks `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, `0005_accounts.sql` relies on D1's migration ledger (`d1_migrations`) for one-time execution on upgrade while making `CREATE TABLE IF NOT EXISTS`, index/trigger creation, legacy backfill (`WHERE NOT EXISTS`), and `settings` updates safe against partial re-execution. Do not wrap statements in explicit `BEGIN`/`COMMIT` (forbidden in D1 migrations).

---

## 5. Stage 1–8 Execution Checklist

1. **Stage 1 (Backend DB):** Implement `backend/migrations/0005_accounts.sql` + `tests/migrations-accounts.test.ts`; verify fresh `0001..0005` & populated `0001..0004 -> 0005` upgrade, ciphertext decryptability, FKs, triggers, `usage_daily` legacy bucket, and `workerd` `applyD1Migrations` rerun safety. (**Gate 1**)
2. **Stage 2 (Backend Domain & Admin API):** Implement `AccountsRepository`, `AccountService`, admin `/accounts` & `/accounts/:accountId/credentials` routes, `ProviderDetails`/cascade delete update, backward-compat `/providers/:id/credentials`, `PATCH /credentials/:id { account_id }`, 9-case `/test` matrix, `Model` eligibility (`all_accounts`/`selected_accounts`), `DashboardData.accounts[]`, and `RoutingPolicy.max_per_provider_attempts` (`1..5`). Update SQL test fixtures as needed and pass full account API + IDOR + concurrency tests. (**Gate 2**)
3. **Stage 3 (Backend Routing & Health Isolation):** Implement Account-first fairness routing (`1` slot per unique `account.id`), `model_account_eligibility`, atomic closed-circuit `recordFailureAtomic`, single-Worker `half_open_probe_token` leases + timeout recovery, sibling-aware provider escalation (`openCircuitOnAllAccountsOutage`), KV invalidation, and `free_only = 1` isolation. (**Gate 3**)
4. **Stage 4 (Backend Usage, Quotas, Backup v2 & D1 Accounting):** Add `account_id` attribution across `UsageRepository`/`QuotaService`/`usage/summary?group_by=account`, shared `SettingsService.listAll()` batching, `d1-write-accounting.ts` 5 reconciliation fixes (`accountsSchemaActive = true`), and `BackupService` `v1`/`v2`. (**Gate 4**)
5. **Stage 5 (Backend Docs, Complete Suite & CI Workerd Verification):** Update docs (`ACCOUNT_API_CONTRACT.md`, `ACCOUNT_MIGRATION_AND_RECOVERY.md`, `02-database.md`, `03-api-contract.md`, `06-routing.md`, `07-monitoring.md`), write `ACCOUNT_ARCHITECTURE_COMPLETION_REPORT.md`, run `pnpm typecheck` + `pnpm test` + Linux CI `Workerd` + `wrangler deploy --dry-run` on `feat/account-architecture`. (**Gate 5**)
6. **Stage 6 (Android Account Integration on `Tikala` `feat/account-architecture`):** Add `AccountRecord` & account endpoints, `Provider -> Account -> Credential` UI, 9-case test guards, eligibility preview, `FLAG_SECURE`/Keystore safety, analyzer + unit/widget tests + CI debug APK build. (**Gate 6**)
7. **Stage 7 (Remaining Approved RelayNest Backend & Android Work — Only After Gate 5 & Gate 6):** Backend SSRF check in `ModelService.testAvailability()`, Stage 5 Groups/Models/Routing Policy (`free_only` guard), Phase 1B Flutter sync (`PATCH /keys/:id`, `POST /providers/:id/reset-health`, `remote-models`, `worker_subrequests_daily`), Stage 6 Usage/Requests/Hosting/Alerts/Audit, Stage 7 Settings/Backup/Diagnostics, and full contract verification.
8. **Stage 8 (Final APK & Release Readiness):** Local/CI Flutter analyze + tests + debug APK artifact verification, device smoke test where possible (without mutating prod/staging), Release signing status check, and final status reports (`RELAYNEST_FINAL_REMAINING_WORK_STATUS.md`, `RELAYNEST_FINAL_EXECUTION_STATUS.md`, `RELAYNEST_ANDROID_RELEASE_READINESS.md`).
