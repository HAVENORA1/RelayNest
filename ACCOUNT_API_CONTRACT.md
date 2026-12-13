# RelayNest — Account Architecture API Contract

- **Branch:** `feat/account-architecture` (Stages 1–5)
- **Migration:** `backend/migrations/0005_accounts.sql`
- **Status:** Implemented & verified in Node test suite; Linux `workerd` CI verification pending Stage 5 push

---

## 1. Account Entity & Safe DTO Contract

Each `Provider` (`providers`) owns one or more `Account` (`accounts`) records, and each `Credential` (`credentials`) belongs to exactly one `Account` via `credentials.account_id` with composite foreign key `(account_id, provider_id)` and `ON DELETE RESTRICT`.

### Public Account DTO fields (`accounts.routes.ts`, `accounts.repository.ts`)

Returned on list/detail endpoints (`GET /admin/v1/providers/:providerId/accounts`, `GET /admin/v1/accounts/:id`, and mutations):

- `id`: `string` (`acct_...` or `acct_leg_...` for backfilled 1:1 accounts)
- `provider_id`: `string`
- `label`: `string` (unique per `provider_id`)
- `priority`: `number` (default `100`, lower = higher priority)
- `enabled`: `number` (`0 | 1`)
- `health_status`: `'healthy' | 'cooldown' | 'degraded' | 'invalid' | 'unknown'`
- `consecutive_failures`: `number`
- `circuit_open_until`: `number | null`
- `last_failure_at`: `number | null`
- `last_used_at`: `number | null`
- `last_error_code`: `string | null`
- `owner_note`: `string | null`
- `priority`: `number` (default `100`, lower = higher priority)
- `enabled`: `boolean` (`true | false`)
- `health_status`: `'healthy' | 'cooldown' | 'degraded' | 'invalid' | 'unknown'`
- `consecutive_failures`: `number`
- `circuit_open_until`: `number | null`
- `half_open_probe_expires_at`: `number | null`
- `last_failure_at`: `number | null`
- `last_used_at`: `number | null`
- `last_error_code`: `string | null`
- `last_health_check_at`: `number | null`
- `created_at`: `number`
- `updated_at`: `number`

### Safe Rollup & Availability Reason

Derived by `AccountService` without exposing raw probe tokens or credential secrets:

- `credential_count`: total credentials bound to the Account
- `enabled_credential_count`: enabled credentials bound to the Account
- `usable_credential_count`: credentials that are `enabled = 1`, `health_status != 'invalid'`, and `(cooldown_until IS NULL OR cooldown_until <= now)`
- `invalid_credential_count` / `cooldown_credential_count`: masked health summary counts
- `effective_availability`: `'usable' | 'no_credentials' | 'all_credentials_disabled' | 'all_credentials_invalid' | 'cooldown' | 'disabled'`

**Secret & lease hygiene:**
- `accounts.half_open_probe_token` and `accounts.half_open_probe_expires_at` are internal coordination columns and are never included in API responses, exports, or structured logs.
- Encrypted credential payloads (`secret_enc`), cipher salts/nonces, and plaintext API keys are never returned on any read or test response.

---

## 2. Admin Endpoints

All endpoints require `Authorization: Bearer <admin-token>` under `/admin/v1`.

| Method | Path | Purpose | Key Rules / Response |
|---|---|---|---|
| `GET` | `/providers/:providerId/accounts` | List accounts for provider | Returns `200` with rollups & `effective_availability`; `404` if provider missing |
| `POST` | `/providers/:providerId/accounts` | Create account | Body: `{ label, owner_note?, priority?, enabled? }`; `409 conflict` / `account_label_conflict` on duplicate `(provider_id, label)`; clears `models:public:v1` KV cache |
| `GET` | `/accounts/:id` | Get single account | Includes safe rollups, `credentials[]`, and `eligible_model_ids[]` |
| `PATCH` | `/accounts/:id` | Update account | Body: `{ label?, owner_note?, priority?, enabled?, reset_health? }`; `409` on label conflict; records audit event + busts KV cache |
| `DELETE` | `/accounts/:id` | Guarded atomic account delete | Query params: `reassign_to_account_id?`, `transfer_model_eligibility=true|false?`, `on_empty_model_eligibility=switch_to_all_accounts|disable_models?`, `confirm_last_account=true|false?`; enforces single-batch cleanup, `ON DELETE RESTRICT`, `selected_accounts` invariant triggers, and last-account protection (`409 conflict` vs `422 validation_failed`) |
| `POST` | `/accounts/:id/test` | Account-scoped connection test | Optional `{ credential_id? }`; validates `credential_id` belongs to `:id` (`422` otherwise) |
| `POST` | `/accounts/:id/reset-health` | Reset account health | Clears `consecutive_failures`, `circuit_open_until`, `last_error_code`, and active half-open probe lease; sets `health_status = 'unknown'`; does **not** override `invalid` credentials automatically |
| `GET` | `/accounts/:accountId/credentials` | List masked credentials in account | Returns masked credential metadata including `account_id` |
| `POST` | `/accounts/:accountId/credentials` | Add credential directly under account | Encrypts secret with AES-256-GCM using `cred:<id>` AAD and binds `account_id = :accountId` |

---

## 3. Backward-Compatible Credential Endpoints & Reassignment

- `POST /admin/v1/providers/:providerId/credentials`: Accepts optional `account_id`. If omitted, binds to the provider's unique active default/primary account when unambiguous; rejects cross-provider `account_id` with `422 account_provider_mismatch` and ambiguous multi-account omission with explicit `422 validation_failed`.
- `PATCH /admin/v1/credentials/:id`: Accepts optional `account_id` to move a credential to another Account under the **same** provider (`422 account_provider_mismatch` if target belongs to a different provider). Moving `account_id` preserves `cred:<id>` AAD so existing encrypted secrets remain decryptable without re-encryption, and preserves historical `usage_daily` / `quota_snapshots` rows attributed to the prior account.

---

## 4. Model Eligibility & Routing Policy

- `POST /admin/v1/models` and `PATCH /admin/v1/models/:id`:
  - `eligibility_mode`: `'all_provider_accounts'` (default) or `'selected_accounts'`
  - `eligible_account_ids`: `string[]` (required and non-empty when `eligibility_mode = 'selected_accounts'`; every account ID must belong to `provider_id` — cross-provider IDs rejected at schema/service validation and enforced by SQLite triggers)
- `GET /admin/v1/models`: Includes `eligibility_mode` and `eligible_account_ids` per model row.
- `PATCH /admin/v1/routing`: Supports `max_per_provider_attempts` (`1..5`), validated in both `admin.schema.ts` and `0005_accounts.sql` `CHECK(max_per_provider_attempts BETWEEN 1 AND 5)`.

---

## 5. Connection Test Resolution (`ConnectionTestService`)

Unified 9-case resolution across:
- `POST /admin/v1/providers/:id/test` (`{ account_id?, credential_id? }`)
- `POST /admin/v1/accounts/:id/test` (`{ credential_id? }`)
- `POST /admin/v1/credentials/:id/test` (`{}`)

Key invariants:
1. Cross-resource mismatches (`credential.account_id !== account_id` or `account.provider_id !== provider_id`) fail with `422` before any upstream call.
2. Disabled account/credential or missing usable credential returns explicit non-mutating validation/state failure instead of silent fallback.
3. `generic_http` adapters return explicit unsupported non-mutating test results (`tested: false` / unsupported status) without degrading health or raising false alerts.
4. `401`/`403` authentication test failures isolate to the tested credential (`health_status = 'invalid'`); `429` sets cooldown on the credential only; `5xx`/timeouts never mark credentials permanently `invalid`.

---

## 6. Usage Attribution, Quotas & Backup v2

- `GET /admin/v1/usage/summary?group_by=account`:
  - Supports `?since=` filter identically across `day`, `provider`, `account`, `credential`, and `model`.
  - Pre-`0005` or unattributed rows (`account_id IS NULL`) are grouped explicitly with `attribution_status: 'legacy_unattributed'`; Account-attributed rows carry `attribution_status: 'attributed'`.
- `GET /admin/v1/quotas`:
  - Returns per-credential quota snapshots showing both the credential's current `account_id` and the snapshot's historical `captured_account_id`. Separate credentials and separate Accounts are never pooled.
- `GET /admin/v1/backup/export` & `POST /admin/v1/backup/import`:
  - Export emits `schema_version: 2`, `credential_restore_supported: false`, explicit `warnings[]`, `accounts[]`, and `model_account_eligibility[]`.
  - Import (`?dry_run=1` supported) accepts both `v1` and `v2` payloads under `.strict()` schema validation, detects label/provider conflicts (`account_label_conflict`, `account_provider_mismatch`), uses trigger-safe `insert-before-prune` updates for `selected_accounts` eligibility rows, clears `models:public:v1` KV cache on non-dry-run imports, and warns cleanly when credentials must be re-added after a clean restore.
