# RelayNest — Usage, Quota, and Hosting Monitoring

- **Document:** Phase 1 design deliverable
- **Status:** Draft for owner review
- **Date:** 2026-12-09

---

## 1. Truth model — every number has a source

RelayNest never shows a single undifferentiated “remaining quota”. Every displayed metric carries:

| Field | Meaning |
|---|---|
| `value` | The number |
| `unit` | requests, tokens, ms, bytes, ops |
| `source` | `provider_api`, `provider_header`, `provider_reported`, `cloudflare_api`, `local_d1_observed`, `local_memory_observed`, `config` |
| `status` | `live`, `cloudflare_reported`, `locally_observed`, `estimated`, `configured`, `unavailable`, `stale`, `temporary` (UI labels: LIVE / CLOUDFLARE-REPORTED / LOCALLY-OBSERVED / ESTIMATED / CONFIGURED / UNAVAILABLE / STALE / TEMPORARY) |
| `observed_at` | Timestamp of the measurement, preserved even when the value is stale |
| `period` | Day/month/minute/window the value applies to |
| `reset_at` | Only when the provider/platform documents it |
| `coverage` | What the number actually covers (e.g. `accepted_gateway_requests`, `provider_attempts`, `relaynest_observed_only`, `account_wide`) |
| `stale` | `true` when the value is older than its freshness policy; the original `observed_at` is preserved |

`provider_api`/`provider_header` are preferred when the retrieval mechanism is known; `provider_reported` is the umbrella label when only provider-reported values are retained. `config`/`configured` means an owner-supplied setting, not a measurement.

If a value is unknown: show **“Quota not exposed by provider”** or **“Unavailable”** — never 0 and never 100% remaining. A stale value is shown with its original timestamp, never refreshed silently or presented as current.

---

## 2. Usage accounting

### 2.1 What is recorded

Per **accepted gateway request** (`gateway_requests`):

- `request_id`, RelayNest key (`client_id`), requested model, resolved fallback group, final status, HTTP status, attempt count, safe error code, duration
- Exactly one row per request that passed the atomic per-key limiter, including validation failures (`status = 'client_error'`, `attempts = 0`)
- **Not** written for requests rejected by the limiter (they do not increment the window); those appear only in Worker logs/analytics

Per gateway attempt (`usage_events`):

- `request_id`, `attempt_no`, RelayNest key (`client_id`), provider, nullable `account_id` (attributed when executed via an Account; NULL for pre-`0005` legacy events), credential, fallback group, upstream model
- HTTP status, normalized error code, retryable flag
- Timed-out / network / rate-limited outcomes
- Input/output/total tokens + `token_source` (`provider_reported`, `estimated`, `unavailable`)
- `duration_ms`, created timestamp

Per day/provider/account/credential (`usage_daily`):

- Keyed by `(date, provider_id, account_bucket, credential_id)` where `account_bucket = COALESCE(account_id, '__legacy_unknown__')` plus nullable `account_id`, preserving pre-`0005` historical rows cleanly alongside Account-attributed buckets across mid-day credential moves
- Attempts, successes, failures, provider rate-limit responses
- Provider-reported tokens and estimated tokens in **separate columns**
- `GET /admin/v1/usage/summary?group_by=account` exposes both `account_id` and `attribution_status` (`'attributed' | 'legacy_unattributed'`).

### 2.2 Provider-reported tokens (preferred)

- Extracted by the adapter from documented response fields (`usage.*`, `usageMetadata.*`).
- Marked `provider_reported` and shown as the primary number.
- If provider output is missing usage data → `unavailable`, not zero.

### 2.3 Estimated tokens (fallback only)

- Used only when the provider does not return usage data.
- Method: UTF-8 character count / 4 for text, calculated from request messages and response text; method documented in the app's help text.
- Always labelled **ESTIMATED**; never mixed into provider-reported totals.
- Estimation can be disabled in settings; then the source remains `unavailable`.

### 2.4 Gateway requests vs attempts

- `gateway_requests` rows count **accepted client-facing requests** (authenticated requests that passed the limiter).
- `usage_events` rows count **provider attempts** (including fallbacks).
- The dashboard shows both:
  - **Gateway requests** = count of `gateway_requests` rows in the period (client-facing count)
  - **Attempts** = sum of provider attempts (provider-facing usage)
- This prevents fallback retries from silently disappearing and prevents one client request from being counted multiple times.
- Requests rejected by the per-key limiter (and pre-auth admin rejections) are **not** written to D1 (`gateway_requests` or `rate_limit_windows` increments), by design, to prevent D1 write amplification under abuse; they are visible in Worker logs/analytics (or Cloudflare Edge WAF analytics when configured) and are labelled separately if that source is available.
- The two counts are always labelled with their coverage; neither is presented as official Cloudflare account usage.

---

## 3. Provider quota display

| Provider | Quota/rate data available | Status shown |
|---|---|---|
| OpenRouter | Key info endpoint (`/api/v1/key`) returns limit/usage/remaining when configured; response headers may include rate-limit data | PROVIDER-REPORTED or Unavailable |
| Groq | Documented rate-limit response headers (limits/remaining/reset) when present | PROVIDER-REPORTED |
| Cerebras | To be verified at implementation; only documented headers/fields are used | PROVIDER-REPORTED or Unavailable |
| Gemini | No standard per-key quota API for this use case; usage is visible in Google's own console | “Quota not exposed by provider” |
| Custom | Whatever the owner maps, if documented | as reported |

Rules:

- A provider-reported remaining value is stored in `quota_snapshots` with its optional historical `account_id` (surfaced as `captured_account_id` on `GET /admin/v1/quotas`, alongside the credential's live `account_id`) and `reset_at` (only if reported).
- RelayNest-observed request/attempt counts are shown separately as `LOCALLY-OBSERVED` with their coverage; they are not provider quota numbers.
- Reset times are never guessed; if absent, show “reset time not reported”.
- Separate credentials and separate Accounts never pool or combine quotas into one “total remaining”.
- Multiple credentials/accounts for one provider are shown individually.

---

## 4. Cloudflare hosting monitor

### 4.1 Metrics plan

| Metric | Source | Status when available | If unavailable |
|---|---|---|---|
| Worker requests (per day) | Cloudflare Analytics API (optional token) | CLOUDFLARE-REPORTED | UNAVAILABLE + dashboard link |
| Worker errors | Cloudflare Analytics API | CLOUDFLARE-REPORTED | UNAVAILABLE |
| Worker CPU/duration | Cloudflare Analytics API (if dataset exposes it) | CLOUDFLARE-REPORTED | UNAVAILABLE |
| Gateway requests (accepted) | D1 `gateway_requests` ledger (persistent local observation) | LOCALLY-OBSERVED when the query succeeds and data is fresh | UNAVAILABLE on D1 failure; STALE when older than the freshness window |
| Provider attempts | D1 `usage_events` / `usage_daily` (persistent local observation) | LOCALLY-OBSERVED when the query succeeds and data is fresh | UNAVAILABLE on D1 failure; STALE when older than the freshness window |
| D1 rows read/written (RelayNest operations) | Not reliably measurable from inside a Worker across isolates; optional per-isolate diagnostic counter | TEMPORARY (IN-MEMORY) only, never a total | UNAVAILABLE (default) |
| D1 total operations/storage | Cloudflare API/dashboard | CLOUDFLARE-REPORTED | UNAVAILABLE + dashboard link |
| KV reads/writes (RelayNest operations) | Not reliably measurable from inside a Worker across isolates; optional per-isolate diagnostic counter | TEMPORARY (IN-MEMORY) only, never a total | UNAVAILABLE (default) |
| KV storage | dashboard/API | CLOUDFLARE-REPORTED | UNAVAILABLE + dashboard link |
| Plan name | settings | CONFIGURED (verified flag) | shown as unverified |
| Plan limits | settings (editable, timestamped) | CONFIGURED | shown as unverified |

**Do not** present local counters as account-wide Cloudflare usage. Even the persistent local ledger only sees traffic that reached RelayNest and was successfully written to D1; a Worker crash, D1 write failure, or a request rejected before the ledger can make it incomplete. Cloudflare's official account metrics include health checks, admin calls, cron, retries, and platform internals that RelayNest cannot fully observe.

### 4.2 Local counter classes and freshness

**Persistent local observation (`local_d1_observed`)**

- Derived from D1 tables (`gateway_requests`, `usage_events`, `usage_daily`) or from hourly aggregate rows in `hosting_metrics`.
- Survives isolates, deploys, and cold starts.
- Observed only after the relevant row is committed. A failed ledger write is a coverage gap, not a zero.
- `observed_at` is the timestamp of the latest committed row included (or the aggregate's period end). `coverage` states `accepted_gateway_requests` or `provider_attempts`.
- If the query fails or D1 is unavailable → `UNAVAILABLE`, never `0`.
- If the newest data is older than `metrics.local_stale_after_seconds` (default: 2 × refresh interval) → `STALE`, with the original `observed_at` preserved. No silent refresh.
- Never labelled or described as official Cloudflare account usage.

**Temporary in-memory observation (`local_memory_observed`)**

- Lives inside one Worker isolate; resets on isolate eviction, deploy, or cold start.
- Cannot be summed across isolates and cannot represent account-wide totals.
- May be shown only as an explicitly labelled diagnostic (`TEMPORARY`, with the isolate's start time); if no counter exists in the current isolate → `UNAVAILABLE`, never `0`.
- Never used for quota enforcement, billing, threshold alerts, or “remaining” calculations.
- Never presented as Cloudflare-reported data.

**Rules for both classes**

- Keep the `source`, `status`, `coverage`, and `observed_at` fields end to end (D1 → API → app).
- A stale or unavailable value must not trigger a “0% used” alert.
- The app must not blend local counts with provider/Cloudflare counts into a single unlabeled total.
- If local recording is disabled or cannot be trusted, show `UNAVAILABLE` or `STALE`, not an estimate.

### 4.3 Analytics implementation

- Optional secret `CF_ANALYTICS_TOKEN` (Account Analytics:Read) + var `CF_ACCOUNT_ID`.
- Hourly cron calls the Cloudflare GraphQL Analytics API for Workers invocation/error metrics (dataset names verified at implementation time).
- Results are stored in `hosting_metrics` with `source = 'cloudflare_api'`, `status = 'cloudflare_reported'`, period start/end, and `observed_at`.
- If the token is absent, the API call fails, or the dataset/plan does not expose data: store/display `UNAVAILABLE` with a direct Cloudflare dashboard link. No estimates are substituted.
- If the Analytics API returns delayed data, display the timestamp and a “Data may be delayed” note.
- D1/KV authoritative operation counts and storage: use the Cloudflare dashboard/API where officially available; otherwise mark `UNAVAILABLE`. Persistent local D1 ledgers are labelled `LOCALLY-OBSERVED` with their coverage; per-isolate in-memory counters are labelled `TEMPORARY` and are never claimed to be complete.

### 4.4 Plan limits and verification

- Limits live in `settings` (`plan.workers`, `plan.d1`, `plan.kv`) as editable objects. The values below are **illustrative placeholders, not guaranteed current Cloudflare limits**:

```json
{
  "requests_per_day": 100000,
  "cpu_ms_per_invocation": 10,
  "reset": "00:00 UTC",
  "verified": false,
  "source_url": "https://developers.cloudflare.com/workers/platform/limits/",
  "last_verified_at": null
}
```

- The app shows “Unverified — verify against Cloudflare docs” until the owner marks them verified.
- Code never hard-codes these numbers for enforcement; they are used only for progress bars/alerts when the owner confirms them.
- Emergency behavior: if a configured limit is reached, RelayNest returns a safe `503 service_unavailable` for gateway traffic (if the owner enabled the guard) and keeps the admin API available for diagnosis while D1 is reachable, subject to its own rate limiter. It never upgrades a plan or enables paid resources.

### 4.5 Reset times

- Only displayed when documented by Cloudflare for the specific resource.
- Missing reset time → “Reset time not documented/available”, not a guess.

---

## 5. Alerts

### 5.1 Thresholds (RelayNest's own, defaults)

| Level | Threshold |
|---|---|
| Notice | 70% |
| Warning | 80% |
| Critical | 90% |
| Emergency | 95% |
| Limit reached | 100% |

Configurable in the app. These are RelayNest warnings, **not** provider or Cloudflare rules, and the UI says so.

### 5.2 Alert types

- `provider_rate_limited` — 429 observed; includes credential label and reset time if reported
- `credential_invalid` — provider 401/403 flagged
- `provider_unavailable` — repeated 5xx/timeouts; circuit opened
- `usage_threshold` — provider-reported or configured-limit percentage crossed
- `hosting_threshold` — Worker/D1/KV configured limit percentage crossed
- `storage_issue` — D1 write/read errors, migration problems
- `backend_health_failed` — health check failure
- `invalid_model` — provider reports model not found / unsupported
- `metrics_unavailable` — monitoring source failing (not critical)

### 5.3 Evaluation and deduplication

- Evaluated on dashboard refresh and hourly cron.
- `dedupe_key = type + resource_id`; an unresolved alert with the same key within 1 hour is not duplicated.
- Alert lifecycle: created → acknowledged → resolved. Resolved alerts remain in history.
- Only real measurements trigger threshold alerts; unavailable data never triggers “0%” alerts.

---

## 6. Dashboard API shape (design)

`GET /admin/v1/dashboard` returns a single aggregated payload:

```json
{
  "data": {
    "environment": "production",
    "version": "0.1.0",
    "gateway_base_url": "https://relaynest.<sub>.workers.dev/v1",
    "last_health_check_at": 1765284000000,
    "last_metrics_refresh_at": 1765284000000,
    "stale": false,
    "providers": { "total": 4, "enabled": 4, "healthy": 3, "degraded": 0, "cooldown": 1, "invalid": 0, "disabled": 0 },
    "accounts": { "total": 6, "enabled": 6, "healthy": 4, "cooldown": 1, "invalid": 0, "usable": 4, "no_credentials": 1 },
    "credentials": { "total": 5, "enabled": 5, "invalid": 0, "cooldown": 1 },
    "keys": { "total": 2, "enabled": 2 },
    "models": { "total": 12, "enabled": 12 },
    "usage_today": {
      "gateway_requests": { "value": 120, "source": "local_d1_observed", "status": "locally_observed", "coverage": "accepted_gateway_requests", "observed_at": 1765284000000, "stale": false },
      "attempts": { "value": 128, "source": "local_d1_observed", "status": "locally_observed", "coverage": "provider_attempts", "observed_at": 1765284000000, "stale": false },
      "attempt_success": { "value": 120, "source": "local_d1_observed", "status": "locally_observed", "coverage": "provider_attempts", "observed_at": 1765284000000, "stale": false },
      "attempt_failure": { "value": 8, "source": "local_d1_observed", "status": "locally_observed", "coverage": "provider_attempts", "observed_at": 1765284000000, "stale": false },
      "provider_tokens": { "input": 12000, "output": 18000, "total": 30000, "source": "provider_reported", "status": "live", "observed_at": 1765284000000 },
      "estimated_tokens": { "input": null, "output": null, "total": null, "status": "unavailable" },
      "sources": ["provider_reported", "local_d1_observed"]
    },
    "recent_requests": [
      { "request_id": "req_...", "model": "llama-3.3-70b-chat", "provider": "groq", "status": "success", "duration_ms": 840, "tokens_total": 210, "token_source": "provider_reported", "created_at": 1765284000000 }
    ],
    "hosting": {
      "worker_requests": { "value": 340, "source": "cloudflare_api", "status": "cloudflare_reported", "coverage": "account_wide", "observed_at": 1765284000000 },
      "worker_errors": { "value": 2, "source": "cloudflare_api", "status": "cloudflare_reported", "coverage": "account_wide", "observed_at": 1765284000000 },
      "gateway_requests": { "value": 120, "source": "local_d1_observed", "status": "locally_observed", "coverage": "accepted_gateway_requests", "observed_at": 1765284000000, "stale": false },
      "d1_rows_written": { "value": null, "source": "local_memory_observed", "status": "unavailable", "coverage": "relaynest_observed_only", "observed_at": null, "stale": false },
      "plan": { "name": "Free", "verified": false }
    },
    "alerts": [ { "id": "...", "type": "provider_rate_limited", "severity": "warning", "title": "Groq credential cooling down", "created_at": 1765284000000 } ]
  }
}
```

Recent requests are capped (default 10) and never include secrets or raw provider payloads.

---

## 7. Failure behavior of monitoring

- Metrics collection is isolated; an alert/metrics failure never fails inference.
- If a metrics refresh fails: show the last cached values with `status = 'stale'`, `stale: true`, and the original `observed_at` — never zero and never re-timestamped.
- If the D1 ledger query fails: local metrics show `UNAVAILABLE`, not zero. The gateway may still be serving traffic; the app labels the gap.
- If a Worker isolate restarts: all `local_memory_observed` counters are gone and show `UNAVAILABLE`; persistent `local_d1_observed` metrics survive if D1 is reachable.
- If D1 is unavailable: dashboard returns `503 service_unavailable`, gateway returns the same (no fake success).
- If Cloudflare Analytics is unavailable: those cards show `UNAVAILABLE` + dashboard link; everything else works. Local metrics never fill the gap silently.
- The app caches the last successful dashboard payload and labels it `STALE` when offline, preserving the original timestamp and source.
- Local metrics are never presented as official Cloudflare account usage, even when fresh.

---

## 8. Retention and privacy

- `gateway_requests`: 90 days default (configurable), cleaned daily in bounded batches.
- `usage_events`: 90 days default (configurable), cleaned daily in bounded batches.
- `usage_daily`: kept indefinitely by default (`D4`, 1 row per active `(date, provider_id, credential_id)` per day); potential long-term monotonic D1 storage growth over multi-year operation or credential churn is monitored against D1 Free storage limits (any future archival/pruning requires owner approval).
- `hosting_metrics`: 30 days default (configurable), cleaned daily in bounded batches while retaining the latest snapshot per `metric_name` so stale history preserves its original `observed_at`.
- `rate_limit_windows`: cleaned by cron where `expires_at < now` (600 s grace after window end, so minute windows clear after ~10 min while active `gw_daily:` windows remain protected until UTC day end + 600 s); not exported.
- `quota_snapshots`: 7 days detail; latest per credential shown.
- `alert_events`: 90 days after resolution.
- `audit_events`: 180 days.
- No message content is stored; usage rows store only ids, counts, tokens, timings, status.
- `user` field from requests is forwarded to providers when supported but not stored in D1.
