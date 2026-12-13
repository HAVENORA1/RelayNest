# RelayNest — Account Migration, Concurrency Recovery & D1 Budget Guide

- **Migration Sequence:** `0001_init.sql` → `0002_seed_defaults.sql` → `0003_circuit_window.sql` → `0004_d1_write_budget.sql` → `0005_accounts.sql`
- **Baseline:** `0001–0004` preserved byte-for-byte without modification.

---

## 1. `0005_accounts.sql` Schema & Invariants

1. **`accounts` table & indexes:**
   - Stores per-provider account health (`health_status`, `consecutive_failures`, `circuit_open_until`, `last_failure_at`, `last_used_at`, `last_error_code`) and half-open probe lease coordination (`half_open_probe_token`, `half_open_probe_expires_at`).
   - Enforces `UNIQUE (id, provider_id)` and unique `(provider_id, label)` plus lookup indexes for routing and lease checks.
2. **Idempotent 1:1 Backfill:**
   - Creates `acct_leg_<provider_id>` (legacy 1:1 default Account) for every existing `providers` row with `ON CONFLICT DO NOTHING`.
3. **`credentials` table rebuild with FK safety:**
   - Rebuilds `credentials` cleanly preserving existing ciphertexts (`id`, `secret_enc` AES-256-GCM AAD `cred:<id>` unchanged), adding `account_id TEXT NOT NULL`, `FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE RESTRICT`, and composite `FOREIGN KEY (account_id, provider_id) REFERENCES accounts(id, provider_id) ON DELETE CASCADE`.
4. **Model Eligibility & SQLite Invariant Triggers:**
   - Adds `models.eligibility_mode` (`'all_provider_accounts' | 'selected_accounts'`, default `'all_provider_accounts'`) and `model_account_eligibility(model_id, account_id, provider_id)`.
   - Five SQLite triggers enforce cross-provider rejection on insert/update, require `eligibility_mode = 'selected_accounts'` to retain `>= 1` eligible account on eligibility deletes, and prevent changing `eligibility_mode` to `'selected_accounts'` without eligible rows.
5. **Usage, Quotas & Routing Policies:**
   - Adds nullable `account_id` to `usage_events` and `quota_snapshots`.
   - Rebuilds `usage_daily` with `account_bucket TEXT NOT NULL DEFAULT '__legacy_unknown__'` in primary key `(date, provider_id, account_bucket, credential_id)` so historical pre-`0005` buckets stay distinct from post-`0005` Account buckets across mid-day credential reassignments.
   - Rebuilds `routing_policies` with `max_per_provider_attempts` (`1..5`) and updates `backup.schema_version` setting to `2`.

---

## 2. Half-Open Probe Exclusivity & Crash Recovery

- **Lease Acquisition (`AccountsRepository.tryAcquireHalfOpenProbe`):**
  - Executed just-in-time before an upstream attempt when an Account is in expired `cooldown` (`circuit_open_until <= now`) or holds an already-expired `half_open_probe_expires_at <= now`.
  - Atomically assigns a fresh random `half_open_probe_token` and `half_open_probe_expires_at = now + leaseMs`.
  - Concurrent Workers whose compare-and-set loses receive `{ acquired: false }` and **skip/defer** that candidate cleanly without recording a false attempt/failure (`0` upstream calls, `0` failure penalty).
- **Token-Fenced Health Resets (`FallbackService.recordAttemptSuccess`):**
  - `resetHealthOnSuccess` clears `cooldown` and resets `consecutive_failures = 0` only when `health_status != 'cooldown' OR half_open_probe_token = ?`, preventing an outdated probe response from resetting a newly re-opened circuit or stealing another Worker's probe lease.
- **Immediate Lease Release & Crash Recovery:**
  - `releaseHalfOpenProbeLease(accountId, probeToken, now)` runs on `401`/`403` and `429` credential-isolated failures so healthy sibling credentials on the same Account are not stalled behind the probe lease, and expires automatically via `half_open_probe_expires_at` if a Worker isolate crashes mid-request.

---

## 3. Guarded Account Deletion Recovery Paths

`DELETE /admin/v1/accounts/:id` (`AccountService.delete`) handles four safety conditions inside a single `db.batch()`:
1. **Last-account guard:** Requires `?confirm_last_account=true` when deleting the sole remaining account of an enabled provider (`409 conflict` otherwise).
2. **Restricted credentials:** Blocks deletion (`409 conflict`) if credentials remain attached unless `?reassign_to_account_id=<target>` moves them atomically inside the same batch to a target account on the same provider (optionally preserving selected-model eligibility via `?transfer_model_eligibility=true`).
3. **`selected_accounts` eligibility guard:** Blocks if the deletion would leave any model in `'selected_accounts'` mode with zero eligible accounts (`409 conflict`) unless `?on_empty_model_eligibility=switch_to_all_accounts` or `?on_empty_model_eligibility=disable_models` (or `transfer_model_eligibility=true` with `reassign_to_account_id`) is explicitly supplied.
4. **Concurrency & rollback discrimination:** Catches SQLite trigger aborts (`malformed JSON` / constraint errors), re-validates target account existence/provider (`422` if stale cross-provider target) vs atomic conflict (`409`), leaving zero partial mutations on rollback.

---

## 4. D1 Write Budget Guard Accounting (`0005` + Stage 4)

- **Index-aware write table costs (`src/utils/d1-write-accounting.ts`):**
  - `accountsSchemaActive` defaults to `true` (`usage_events = 8`, `usage_daily = 5`, `credentials = 5`, `credentials_quota_snapshots = 4`, `model_account_eligibility = 3`).
  - `winAttemptMax = 38` includes half-open probe lease acquire/clear + usage/health writes; crash recovery `attemptUpper` factor updated to `27`.
  - Stage `>= 98` reservation gate accurately includes `streamHb` overhead when `isStreaming = true`.
- **Per-request Query & Change Efficiency:**
  - `db.batch()` consolidation keeps worst-case `N = 5` half-open outage within **<= 25 D1 API calls (warm)** / **<= 26 D1 API calls (cold day)** (Cloudflare Workers Free cap: `50`), **<= 49 / 51 logical row changes**, and within `W_max(N=5, M=2) = 168` estimated physical writes.
  - Per-request `SettingsService` opt-in cache (`enableRequestCache: true` scoped strictly to HTTP gateway request context) ensures `SELECT * FROM settings` executes **once** per gateway request while preserving fresh reads for tests and admin mutations.
