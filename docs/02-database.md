# RelayNest — D1 Database Design

- **Document:** Phase 1 design deliverable
- **Status:** Draft for owner review
- **Date:** 2026-12-09
- **Database:** Cloudflare D1 (SQLite)
- **Migrations:** `backend/migrations/` (created in Phase 2)

---

## 1. Conventions

| Concern | Convention |
|---|---|
| Primary keys | `TEXT` UUID v4 (`crypto.randomUUID()`), generated in the Worker |
| Timestamps | `INTEGER` Unix epoch **milliseconds**, UTC |
| Calendar dates | `TEXT` `YYYY-MM-DD`, UTC |
| Booleans | `INTEGER` 0/1 with `CHECK` constraints |
| JSON | `TEXT` containing JSON, validated in the service layer (SQLite has no JSON schema enforcement) |
| Enums | `TEXT` + `CHECK` |
| Secrets | Never stored in plaintext; provider credentials use AES-256-GCM (`encrypted_secret`) |
| Usage history | Not foreign-keyed to providers/credentials, so history survives deletions |

`PRAGMA foreign_keys` enforcement in D1 is verified during Phase 2; repositories also perform explicit child cleanup where needed so correctness does not depend on it.

---

## 2. Entity overview

```
fallback_groups 1─< models >─ providers
providers 1─< credentials
providers 1─< quota_snapshots >─ credentials
gateway_clients 1─< gateway_requests (soft reference)
gateway_clients 1─< usage_events (soft reference)
fallback_groups/models/providers/credentials ──> usage_events, usage_daily (soft references)
rate_limit_windows (per scope + fixed 60 s window)
routing_policies (single active row)
settings (key/value JSON)
audit_events, alert_events, hosting_metrics (append-mostly)
rotation_state (round-robin cursor)
```

`gateway_clients` is the storage name for **RelayNest API keys** (`rn_...`) used by external clients.

---

## 3. Schema (initial migration `0001_init.sql`)

```sql
-- RelayNest initial schema
-- All timestamps are Unix epoch milliseconds (UTC).

CREATE TABLE providers (
  id                    TEXT PRIMARY KEY,
  name                  TEXT NOT NULL,
  base_url              TEXT NOT NULL,
  adapter_type          TEXT NOT NULL CHECK (adapter_type IN ('openai_compatible','gemini','generic_http')),
  auth_type             TEXT NOT NULL CHECK (auth_type IN ('bearer','x_goog_api_key','custom_header')),
  auth_header_name      TEXT,
  request_path          TEXT,
  extra_headers_json    TEXT NOT NULL DEFAULT '{}',
  enabled               INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  priority              INTEGER NOT NULL DEFAULT 100,
  timeout_ms            INTEGER NOT NULL DEFAULT 60000 CHECK (timeout_ms BETWEEN 1000 AND 120000), -- per-provider attempt timeout cap (range 1–120 s; default 60 s, pending owner approval)
  fallback_enabled      INTEGER NOT NULL DEFAULT 1 CHECK (fallback_enabled IN (0,1)),
  health_status         TEXT NOT NULL DEFAULT 'unknown'
                        CHECK (health_status IN ('healthy','degraded','cooldown','invalid','unknown')),
  consecutive_failures  INTEGER NOT NULL DEFAULT 0,
  circuit_open_until    INTEGER,
  last_error_code       TEXT,
  last_health_check_at  INTEGER,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL
);

CREATE INDEX idx_providers_enabled_priority ON providers(enabled, priority, id);

CREATE TABLE credentials (
  id                    TEXT PRIMARY KEY,
  provider_id           TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  label                 TEXT NOT NULL,
  encrypted_secret      TEXT NOT NULL,
  encryption_key_version INTEGER NOT NULL DEFAULT 1,
  key_fingerprint       TEXT NOT NULL,
  enabled               INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  health_status         TEXT NOT NULL DEFAULT 'unknown'
                        CHECK (health_status IN ('healthy','degraded','cooldown','invalid','unknown')),
  cooldown_until        INTEGER,
  consecutive_failures  INTEGER NOT NULL DEFAULT 0,
  last_used_at          INTEGER,
  last_error_code       TEXT,
  last_tested_at        INTEGER,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL
);

CREATE INDEX idx_credentials_provider ON credentials(provider_id, enabled);
CREATE INDEX idx_credentials_cooldown ON credentials(cooldown_until);

CREATE TABLE fallback_groups (
  id                         TEXT PRIMARY KEY,
  public_id                  TEXT NOT NULL,            -- unique gateway-facing fallback-group id
  display_name               TEXT NOT NULL,
  required_capabilities_json TEXT NOT NULL DEFAULT '{"text_chat":true}',
  notes                      TEXT,
  enabled                    INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  created_at                 INTEGER NOT NULL,
  updated_at                 INTEGER NOT NULL
);

CREATE UNIQUE INDEX ux_fallback_groups_public ON fallback_groups(public_id);
CREATE INDEX idx_fallback_groups_enabled ON fallback_groups(enabled);

-- A model row represents one provider-specific membership in one explicit fallback group.
-- The same (provider_id, upstream_model_id) may appear in separate groups (e.g. a shared
-- fallback pool and a one-member pinned group), but cannot appear twice in the same group.
-- Fallback is allowed only among members of the requested group (never across groups).
CREATE TABLE models (
  id                 TEXT PRIMARY KEY,
  provider_id        TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  group_id           TEXT NOT NULL REFERENCES fallback_groups(id) ON DELETE CASCADE,
  upstream_model_id  TEXT NOT NULL,             -- provider's real model id
  display_name       TEXT NOT NULL,
  cost_class         TEXT NOT NULL DEFAULT 'unknown'
                     CHECK (cost_class IN ('free','paid','unknown')),
  enabled            INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  capabilities_json  TEXT NOT NULL DEFAULT '{"text_chat":true,"streaming":false,"params":{}}',
  context_length     INTEGER,                   -- only if owner-verified; never invented
  max_output_tokens  INTEGER,
  metadata_json      TEXT NOT NULL DEFAULT '{}',
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);

CREATE UNIQUE INDEX ux_models_group_provider_upstream ON models(group_id, provider_id, upstream_model_id);
CREATE INDEX idx_models_group_enabled ON models(group_id, enabled);
CREATE INDEX idx_models_provider_enabled ON models(provider_id, enabled);

CREATE TABLE routing_policies (
  id                          TEXT PRIMARY KEY,
  name                        TEXT NOT NULL,
  selection_strategy          TEXT NOT NULL DEFAULT 'priority'
                              CHECK (selection_strategy IN ('priority','round_robin','least_recently_used','least_observed_usage')),
  free_only                   INTEGER NOT NULL DEFAULT 1 CHECK (free_only IN (0,1)),
  auto_routing_enabled        INTEGER NOT NULL DEFAULT 1 CHECK (auto_routing_enabled IN (0,1)),
  max_total_attempts          INTEGER NOT NULL DEFAULT 3 CHECK (max_total_attempts BETWEEN 1 AND 5),
  max_per_provider_attempts   INTEGER NOT NULL DEFAULT 1 CHECK (max_per_provider_attempts BETWEEN 1 AND 2),
  request_timeout_ms          INTEGER NOT NULL DEFAULT 60000 CHECK (request_timeout_ms BETWEEN 5000 AND 120000), -- overall request deadline (all attempts)
  cooldown_seconds            INTEGER NOT NULL DEFAULT 60 CHECK (cooldown_seconds BETWEEN 5 AND 86400),
  circuit_failure_threshold   INTEGER NOT NULL DEFAULT 5 CHECK (circuit_failure_threshold BETWEEN 1 AND 50),
  circuit_window_seconds      INTEGER NOT NULL DEFAULT 300,
  circuit_cooldown_seconds    INTEGER NOT NULL DEFAULT 300,
  retry_policy_json           TEXT NOT NULL DEFAULT '{}',
  is_active                   INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_at                  INTEGER NOT NULL,
  updated_at                  INTEGER NOT NULL
);

CREATE TABLE gateway_clients (
  id                 TEXT PRIMARY KEY,
  label              TEXT NOT NULL,
  key_hash           TEXT NOT NULL,             -- SHA-256 hex of full rn_... key
  key_prefix         TEXT NOT NULL,             -- e.g. "rn_ab12"
  key_last4          TEXT NOT NULL,             -- e.g. "wxyz"
  enabled            INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  rate_limit_per_min INTEGER CHECK (rate_limit_per_min IS NULL OR rate_limit_per_min >= 1), -- NULL = use global default setting
  created_at         INTEGER NOT NULL,
  last_used_at       INTEGER,
  revoked_at         INTEGER
);

CREATE UNIQUE INDEX ux_gateway_clients_hash ON gateway_clients(key_hash);
CREATE INDEX idx_gateway_clients_enabled ON gateway_clients(enabled, revoked_at);

-- One row per authenticated gateway request that passed the rate limiter.
-- Provider attempts are stored separately in usage_events. Best-effort: a crash can lose a row.
CREATE TABLE gateway_requests (
  id             TEXT PRIMARY KEY,              -- req_<uuid>
  client_id      TEXT NOT NULL,
  model_requested TEXT,
  model_resolved TEXT,                          -- fallback group public_id when known
  status         TEXT NOT NULL
                 CHECK (status IN ('success','client_error','provider_error','no_provider','service_error')),
  http_status    INTEGER,
  attempts       INTEGER NOT NULL DEFAULT 0,
  error_code     TEXT,
  duration_ms    INTEGER,
  created_at     INTEGER NOT NULL
);

CREATE INDEX idx_gateway_requests_client_time ON gateway_requests(client_id, created_at);
CREATE INDEX idx_gateway_requests_created ON gateway_requests(created_at);

-- Atomic fixed-window rate limiter. One row per scope per active window.
-- D1 scopes: gw:<client_id>, gw_daily:<client_id> (optional), admin:global (post-auth).
-- Pre-auth admin IP limiting is zero-D1-write (in-memory per isolate + optional Edge WAF).
CREATE TABLE rate_limit_windows (
  scope        TEXT NOT NULL,
  window_start INTEGER NOT NULL,               -- UTC window start ms (60 s minute or 86400 s day)
  expires_at   INTEGER NOT NULL,               -- window end ms + cleanup grace buffer
  count        INTEGER NOT NULL DEFAULT 0,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (scope, window_start)
);

CREATE INDEX idx_rate_limit_windows_expires ON rate_limit_windows(expires_at);

CREATE TABLE usage_events (
  id                TEXT PRIMARY KEY,
  request_id        TEXT NOT NULL,
  attempt_no        INTEGER NOT NULL DEFAULT 1,
  client_id         TEXT,
  provider_id       TEXT,
  credential_id     TEXT,
  model_group_public_id TEXT,                    -- fallback group public id (gateway-facing)
  model_upstream_id TEXT,
  status            TEXT NOT NULL CHECK (status IN ('success','error')),
  http_status       INTEGER,
  error_code        TEXT,
  retryable         INTEGER CHECK (retryable IN (0,1)),
  input_tokens      INTEGER,
  output_tokens     INTEGER,
  total_tokens      INTEGER,
  token_source      TEXT NOT NULL DEFAULT 'unavailable'
                    CHECK (token_source IN ('provider_reported','estimated','unavailable')),
  duration_ms       INTEGER,
  created_at        INTEGER NOT NULL
);

CREATE INDEX idx_usage_events_created ON usage_events(created_at);
CREATE INDEX idx_usage_events_client_time ON usage_events(client_id, created_at);
CREATE INDEX idx_usage_events_provider_time ON usage_events(provider_id, created_at);
CREATE INDEX idx_usage_events_model_time ON usage_events(model_group_public_id, created_at);
CREATE INDEX idx_usage_events_request ON usage_events(request_id);

CREATE TABLE usage_daily (
  date                      TEXT NOT NULL,      -- YYYY-MM-DD UTC
  provider_id               TEXT NOT NULL,
  credential_id             TEXT NOT NULL,
  attempts_count            INTEGER NOT NULL DEFAULT 0,   -- provider attempts, not client requests
  success_count             INTEGER NOT NULL DEFAULT 0,
  failure_count             INTEGER NOT NULL DEFAULT 0,
  provider_rate_limit_count INTEGER NOT NULL DEFAULT 0,
  provider_input_tokens     INTEGER NOT NULL DEFAULT 0,
  provider_output_tokens    INTEGER NOT NULL DEFAULT 0,
  provider_total_tokens     INTEGER NOT NULL DEFAULT 0,
  estimated_input_tokens    INTEGER NOT NULL DEFAULT 0,
  estimated_output_tokens   INTEGER NOT NULL DEFAULT 0,
  estimated_total_tokens    INTEGER NOT NULL DEFAULT 0,
  updated_at                INTEGER NOT NULL,
  PRIMARY KEY (date, provider_id, credential_id)
);

CREATE INDEX idx_usage_daily_provider ON usage_daily(provider_id, date);

CREATE TABLE quota_snapshots (
  id              TEXT PRIMARY KEY,
  provider_id     TEXT NOT NULL,
  credential_id   TEXT NOT NULL,
  metric          TEXT NOT NULL CHECK (metric IN ('requests','tokens')),
  period          TEXT NOT NULL DEFAULT 'unknown'
                  CHECK (period IN ('minute','day','month','unknown')),
  limit_value     REAL,
  remaining_value REAL,
  reset_at        INTEGER,
  source          TEXT NOT NULL CHECK (source IN ('provider_header','provider_api')),
  observed_at     INTEGER NOT NULL
);

CREATE INDEX idx_quota_snapshots_latest ON quota_snapshots(credential_id, metric, observed_at);

CREATE TABLE hosting_metrics (
  id           TEXT PRIMARY KEY,
  metric_name  TEXT NOT NULL,
  metric_value REAL,
  unit         TEXT NOT NULL,
  status       TEXT NOT NULL
               CHECK (status IN ('live','cloudflare_reported','locally_observed','estimated','unavailable','stale','temporary')),
  source       TEXT NOT NULL,
  coverage     TEXT NOT NULL DEFAULT 'unknown',
  period_start INTEGER,
  period_end   INTEGER,
  observed_at  INTEGER NOT NULL,
  note         TEXT
);

CREATE INDEX idx_hosting_metrics_latest ON hosting_metrics(metric_name, observed_at);

CREATE TABLE alert_events (
  id              TEXT PRIMARY KEY,
  type            TEXT NOT NULL,
  severity        TEXT NOT NULL
                  CHECK (severity IN ('notice','warning','critical','emergency','limit_reached')),
  title           TEXT NOT NULL,
  detail          TEXT NOT NULL,
  resource_type   TEXT,
  resource_id     TEXT,
  dedupe_key      TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  acknowledged_at INTEGER,
  resolved_at     INTEGER
);

CREATE INDEX idx_alert_events_open ON alert_events(resolved_at, created_at);
CREATE INDEX idx_alert_events_dedupe ON alert_events(dedupe_key, created_at);

CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE audit_events (
  id                  TEXT PRIMARY KEY,
  actor               TEXT NOT NULL,            -- v1: "owner"
  action              TEXT NOT NULL,            -- e.g. "provider.create"
  resource_type       TEXT NOT NULL,
  resource_id         TEXT,
  safe_metadata_json  TEXT NOT NULL DEFAULT '{}',
  created_at          INTEGER NOT NULL
);

CREATE INDEX idx_audit_events_created ON audit_events(created_at);
CREATE INDEX idx_audit_events_resource ON audit_events(resource_type, resource_id);

CREATE TABLE rotation_state (
  scope      TEXT PRIMARY KEY,
  last_index INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
```

### 3.1 Seed defaults (`0002_seed_defaults.sql`)

- One active routing policy: `id = 'default'`, `selection_strategy = 'priority'`, `free_only = 1`, `auto_routing_enabled = 1`, attempts 3, timeout 60 000 ms, cooldown 60 s, circuit 5 failures / 300 s window / 300 s cooldown.
- `settings` rows (all editable from the app):
  - `alerts.thresholds` → `{"notice":70,"warning":80,"critical":90,"emergency":95,"limit":100}`
  - `gateway.default_rate_limit_per_min` → `60` (per RelayNest key, D1)
  - `gateway.daily_rate_limit_per_key` → `null` (optional daily emergency cap `gw_daily:<client_id>`; disabled by default)
  - `admin.default_rate_limit_per_min` → `120` (global, post-auth, D1)
  - `admin.ip_rate_limit_per_min` → `300` (pre-auth, per isolate per client IP in memory; 0 D1 writes)
  - `admin.missing_ip_rate_limit_per_min` → `30` (pre-auth fallback bucket `admin_ip:unknown` in production when `CF-Connecting-IP` is absent)
  - `rate_limit.cleanup_grace_seconds` → `600` (grace period after `window_end` before `expires_at` cleanup)
  - `gateway.body_limit_bytes` → `2097152`
  - `gateway.min_attempt_budget_ms` → `2000`
  - `gateway.stream_idle_timeout_ms` → `30000`
  - `gateway.stream_max_duration_ms` → `600000`
  - `metrics.refresh_interval_seconds` → `60`
  - `usage.retention_days` → `90`
  - `gateway_requests.retention_days` → `90`
  - `hosting_metrics.retention_days` → `30`
  - `audit.retention_days` → `180`
  - `alerts.retention_days` → `90`
  - `plan.workers`, `plan.d1`, `plan.kv`, `platform.max_request_duration_ms`, `platform.max_stream_duration_ms` → configurable plan/execution limit objects with
    `{"verified": false, "source_url": "...", "last_verified_at": null}` and indicative/null values.
    **They are not treated as facts by the code; the UI shows "unverified" until verified against official Cloudflare docs in Phase 2.**
  - `backup.schema_version` → `1`
- No fallback groups, providers, credentials, models, or RelayNest keys are seeded.

---

## 4. Migration plan

Wrangler's built-in migration tracking (`d1_migrations`) is used; no custom migrations table.

| Migration | Content |
|---|---|
| `0001_init.sql` | All core tables, constraints, indexes |
| `0002_seed_defaults.sql` | Routing policy + settings defaults |
| `0003_circuit_window.sql` | Provider `last_failure_at` circuit window support |
| `0004_d1_write_budget.sql` | Persistent D1 write-budget daily tracking & active reservation leases |
| `0005_accounts.sql` | First-class `accounts` entity, `credentials.account_id` (`ON DELETE RESTRICT`), `model_account_eligibility` + 5 invariant triggers, `usage_events`/`usage_daily.account_bucket`/`quota_snapshots` attribution, `routing_policies.max_per_provider_attempts`, and `backup.schema_version = 2` |
| `0006_...` onward | Append-only; every future schema change requires a new numbered migration file |

Commands (Phase 2):

```bash
pnpm wrangler d1 migrations apply relaynest-db --local
pnpm wrangler d1 migrations apply relaynest-db --remote
```

Rules:

- Never edit an applied migration; add a new one.
- Every migration must be idempotent where practical (`IF NOT EXISTS`) and tested against a fresh local D1.
- Foreign keys, `CHECK`s, and indexes are part of the contract; changes are reviewed for data compatibility.
- A migration dry-run and rollback plan are documented before any remote apply.

---

## 5. Retention and cleanup

Scheduled handler (hourly; retention daily at 00:xx UTC):

1. Delete `usage_events` older than `usage.retention_days` (default 90) in bounded batches (≤ 5 000 rows per statement/loop to respect D1 limits).
2. Delete `gateway_requests` older than `gateway_requests.retention_days` (default 90) in bounded batches.
3. Delete `rate_limit_windows` where `expires_at < ?` in bounded batches. Because minute windows set `expires_at = window_start + 60_000 + grace_ms` and daily windows (`gw_daily:<client_id>`) set `expires_at = window_start + 86_400_000 + grace_ms`, active daily windows are never deleted by the 600 s grace cleanup.
4. Delete `audit_events` older than `audit.retention_days` (default 180).
5. Delete `alert_events` older than `alerts.retention_days` (default 90) when resolved/acknowledged.
6. Delete `quota_snapshots` older than 7 days (keep latest per credential/metric in the service view).
7. Delete `hosting_metrics` older than `hosting_metrics.retention_days` (default 30) in bounded batches, retaining the latest snapshot per `metric_name` so stale history keeps its original `observed_at`.

**Delete cost:** D1's `rows written` metric generally counts inserts, updates, and deletes; verify billing semantics at implementation time. If deletes are counted, retention cleanup consumes write budget in steady state (roughly one delete per retained event row per day). This is included in the write-budget calculation in §7.

Delete pattern (portable SQLite, avoids `DELETE ... LIMIT` support questions):

```sql
DELETE FROM usage_events
WHERE id IN (SELECT id FROM usage_events WHERE created_at < ? LIMIT 5000);
```

`usage_daily` is kept indefinitely by default (`D4`) for long-term trends (1 row per active `(UTC date, provider_id, credential_id)` per day). While compact for single-owner usage (~1,500–3,650 rows/year for 4–10 active credentials/day), indefinite retention causes monotonic long-term D1 storage growth over multi-year use or frequent credential churn/multi-user growth; storage is monitored against D1 Free limits and any future pruning/archival policy requires explicit owner approval.

---

## 6. Key queries (design)

### 6.1 RelayNest key lookup

```sql
SELECT id, label, enabled, revoked_at, rate_limit_per_min
FROM gateway_clients
WHERE key_hash = ?;
```

If no row, or `enabled = 0`, or `revoked_at IS NOT NULL` → `401 invalid_api_key`.
`last_used_at` is updated at most once per hour per key to save writes.

### 6.2 Candidate resolution for gateway requests

```sql
SELECT m.id AS model_row_id, m.upstream_model_id, m.cost_class, m.capabilities_json,
       m.max_output_tokens, m.context_length,
       g.id AS group_id, g.public_id, g.required_capabilities_json,
       p.id AS provider_id, p.name AS provider_name, p.base_url, p.adapter_type,
       p.auth_type, p.auth_header_name, p.request_path, p.extra_headers_json,
       p.priority, p.timeout_ms, p.fallback_enabled,
       p.health_status AS provider_health_status, p.circuit_open_until
FROM models m
JOIN fallback_groups g ON g.id = m.group_id
JOIN providers p ON p.id = m.provider_id
WHERE g.enabled = 1 AND m.enabled = 1 AND p.enabled = 1
  AND (? = 'auto' OR g.public_id = ?)
ORDER BY p.priority ASC, g.public_id ASC, m.id ASC;
```

The query intentionally returns all enabled members regardless of `cost_class` so the service layer can enforce the exact error precedence in `docs/06-routing.md` §3: capability compatibility first (`400 no_compatible_candidate` / `400 streaming_not_supported`), then `free_only` policy (`503 no_provider_available` with `reason: "free_only"`), then transient cooldown/circuit state (`503 no_provider_available`). **Fallback is strictly scoped to the requested group; `auto` deduplicates eligible candidates by `(provider_id, upstream_model_id, credential_id)` so the same upstream model+credential is never retried twice.**

Credentials are then loaded per provider:

```sql
SELECT id, label, encrypted_secret, encryption_key_version, cooldown_until, enabled
FROM credentials
WHERE provider_id = ? AND enabled = 1
  AND (cooldown_until IS NULL OR cooldown_until < ?)
ORDER BY last_used_at IS NOT NULL, last_used_at ASC, id ASC;
```

### 6.3 Atomic per-key rate limiter (fixed windows)

One statement both increments and checks the limit, so concurrent requests cannot bypass it and retries/attempts cannot double-count it:

```sql
INSERT INTO rate_limit_windows (scope, window_start, expires_at, count, updated_at)
VALUES (?, ?, ?, 1, ?)
ON CONFLICT(scope, window_start) DO UPDATE SET
  count = count + 1,
  updated_at = excluded.updated_at
WHERE rate_limit_windows.count < ?
RETURNING count;
```

- D1 scopes: `gw:<client_id>` (60 s window; `expires_at = window_start + 60_000 + grace_ms`), `gw_daily:<client_id>` (optional UTC day window; `expires_at = window_start + 86_400_000 + grace_ms`), and `admin:global` (post-auth admin only, 60 s window).
- **Pre-auth admin IP limiting is NOT stored in D1** (uses optional Cloudflare Edge WAF + bounded per-isolate in-memory counters; see `docs/05-security.md` §7.2) so unauthenticated floods never burn D1 writes.
- If the statement returns **no row**, the limit is already reached → `429 rate_limited`; the rejected request does **not** increment the count and does not write a `gateway_requests` row.
- D1 executes a single UPSERT atomically; concurrent requests serialize on the row. `ON CONFLICT ... WHERE ... RETURNING` support and blocked-UPSERT write billing must be verified in Phase 2 before claiming the limit as enforced.
- Fixed-window limitation: a client can burst up to almost 2× the limit across a window boundary. This is documented; a sliding-window log would require one row per request and is not used in v1.
- Cleanup: cron deletes only expired windows (`WHERE expires_at < ?`), preserving active minute and `gw_daily:` windows.
- D1 write cost: one row write per accepted request (two if the optional `gw_daily` cap is enabled); rejected requests are expected to write zero rows (verify with local D1 instrumentation).

### 6.4 Gateway request ledger

Written once on **every exit path** of an authenticated request that passed the rate limiter — success, client error, no-provider, provider error, exhaustion, or streaming completion (best-effort; a Worker crash can lose the row):

```sql
INSERT INTO gateway_requests
  (id, client_id, model_requested, model_resolved, status, http_status,
   attempts, error_code, duration_ms, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
```

- `id` = the request id (`req_<uuid>`), one row per client request — **not** one row per provider attempt.
- Validation failures that occur after the limiter are recorded with `status = 'client_error'` and `attempts = 0`.
- Rate-limited rejections have no ledger row (they never pass the limiter); they are visible in Worker logs/analytics, not in app metrics.
- The dashboard separately reports gateway requests (count of `gateway_requests`) and provider attempts (sum from `usage_events`).


### 6.5 Daily usage upsert

```sql
INSERT INTO usage_daily (date, provider_id, credential_id, attempts_count, success_count,
                         failure_count, provider_rate_limit_count,
                         provider_input_tokens, provider_output_tokens, provider_total_tokens,
                         estimated_input_tokens, estimated_output_tokens, estimated_total_tokens,
                         updated_at)
VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(date, provider_id, credential_id) DO UPDATE SET
  attempts_count           = attempts_count + 1,
  success_count            = success_count + excluded.success_count,
  failure_count            = failure_count + excluded.failure_count,
  provider_rate_limit_count = provider_rate_limit_count + excluded.provider_rate_limit_count,
  provider_input_tokens    = provider_input_tokens + excluded.provider_input_tokens,
  provider_output_tokens   = provider_output_tokens + excluded.provider_output_tokens,
  provider_total_tokens    = provider_total_tokens + excluded.provider_total_tokens,
  estimated_input_tokens   = estimated_input_tokens + excluded.estimated_input_tokens,
  estimated_output_tokens  = estimated_output_tokens + excluded.estimated_output_tokens,
  estimated_total_tokens   = estimated_total_tokens + excluded.estimated_total_tokens,
  updated_at               = excluded.updated_at;
```

### 6.6 Round-robin cursor (only when strategy = `round_robin`)

```sql
INSERT INTO rotation_state (scope, last_index, updated_at) VALUES (?, 1, ?)
ON CONFLICT(scope) DO UPDATE SET last_index = last_index + 1, updated_at = excluded.updated_at
RETURNING last_index;
```

Scope example: `rr:<group_public_id>` or `rr:auto`.

### 6.7 Timeout fields

- `routing_policies.request_timeout_ms` (recommended default `60 s` / `60,000 ms`; configurable range `5–120 s`, provisional policy ceiling `120 s`) = **non-streaming overall request timeout** across all attempts (and pre-first-byte deadline for streaming).
- `providers.timeout_ms` (recommended default `60 s` / `60,000 ms`; configurable range `1–120 s`) = **per-provider attempt timeout** cap.
- Effective per-attempt timeout = `min(provider.timeout_ms, remaining_overall_budget)`; if `remaining_overall_budget < gateway.min_attempt_budget_ms` (recommended default `2 s`, range `1–10 s`), no new attempt is started.
- Streaming after first byte clears both pre-stream deadlines and applies `gateway.stream_idle_timeout_ms` (recommended default `30 s`, range `5–120 s`) and `gateway.stream_max_duration_ms` (recommended default and provisional ceiling `10 min`, range `1–10 min`).
- All numeric timeout defaults/ceilings are pending owner approval (`D5`/`D15`) and are bounded by verified Cloudflare platform execution limits (`platform.max_request_duration_ms`, `platform.max_stream_duration_ms`) in Phase 2. Full rules: `docs/06-routing.md` §9.

---

## 7. Write-budget reality (free plan)

### 7.1 Formula (covering `N = 0..5`; default max 3, schema max 5)

Let `N` = provider attempts for one accepted gateway request (`0` on post-limiter rejection before provider execution, `1..3` under default policy, up to `5` at the schema maximum `max_total_attempts = 5`). Each accepted request writes:

```
writes_per_request ≈ (1 + D)      (minute rate-limit window; D = 1 only if optional gw_daily is enabled)
                   + 1            (gateway_requests ledger row)
                   + 2 × N        (usage_events + usage_daily per provider attempt)
                   + U            (credential/provider health/cooldown/recovery updates; ≤ 2 per failed attempt,
                                   plus up to 2 on circuit/failure-counter reset)
                   + A            (alert_events; 0–1 typical due to 1 h dedupe; up to N on cold un-deduped multi-provider storm)
                   + R            (rotation_state; 1 only when round_robin is active)
                   + Q            (quota_snapshots; 0–1, throttled to ≤ 1/min per credential)
```

- `last_used_at` updates on `gateway_clients` and `credentials` are throttled to once per hour per row (excluded from per-request steady state; add +1 on the first hourly hit).
- Pre-limiter rejections (`401 invalid_api_key`, gateway `429 rate_limited`, pre-auth admin `401`/`429`) are expected to cost **0** D1 writes (blocked-UPSERT write billing must be verified in Phase 2).
- **Steady-state retention deletes (`+(N + 1)`):** If D1 counts each deleted row as 1 row written (to be verified in Phase 2), each accepted request eventually induces 1 deleted `gateway_requests` row + `N` deleted `usage_events` rows (`+(N + 1)` writes/request). Post-limiter failed requests (`N = 0`, such as `413`/`400`/`404`/`503`) still induce `+1` steady-state delete (`gateway_requests`). `usage_daily` is retained indefinitely; `rate_limit_windows` cleanup deletes ~1 row per expired scope/window.

### 7.2 Scenarios (from `N = 0` to schema max `N = 5`)

| Scenario | N | D | U | A | R | Q | Writes (no cleanup) | Steady-state incl. `+(N+1)` deletes |
|---|---|---|---|---|---|---|---|---|
| Pre-limiter rejection (`401`, gateway `429`, pre-auth admin) | 0 | 0 | 0 | 0 | 0 | 0 | **0** *(verify blocked UPSERT)* | **~0** |
| Post-limiter failure before provider call (`413`/`400`/`404`/`503`) | 0 | 0 | 0 | 0 | 0 | 0 | **2** | **~3** |
| Single-attempt success | 1 | 0 | 0 *(throttled)* | 0 | 0 | 0 | **4** | **~6** |
| Two attempts, 1 retryable failure then success | 2 | 0 | 2 | 1 | 0 | 0 | **9** | **~12** |
| Default max exhaustion (`N = 3`, `round_robin = off`) | 3 | 0 | 6 | 1 | 0 | 0 | **15** | **~19** |
| Default 3-attempt ceiling (`N = 3`, `R = 1`, `Q = 1`) | 3 | 0 | 6 | 1 | 1 | 1 | **17** *(16 w/o Q)* | **~21** *(~20 w/o Q)* |
| **Schema-max 5-attempt exhaustion (`N = 5`, `R = 0`)** | 5 | 0 | 10 | 1 | 0 | 0 | **23** | **~29** |
| **Schema-max 5-attempt ceiling (`N = 5`, `R = 1`, `Q = 0`, `D = 0`)** | 5 | 0 | 10 | 1 | 1 | 0 | **24** | **~30** |
| **Schema-max 5-attempt ceiling + optional `gw_daily` + `Q`** | 5 | 1 | 10 | 1 | 1 | 1 | **26** *(up to 30 if `A=5` cold burst)* | **~32** *(up to 36 if `A=5`)* |

### 7.3 Assumptions, estimates, and unverified platform limits

1. **Unverified platform limits:** Current Cloudflare Free D1 `rows_written`/day, `rows_read`/day, storage size, `DELETE` write-billing behavior, and blocked-`UPSERT` write-billing behavior are **not guaranteed current**. Historical ~100,000 rows written/day is used below **strictly as an illustrative placeholder `X`**. Actual limits remain `verified: false` in `settings` until verified against official Cloudflare docs and D1 instrumentation in Phase 2.
2. **Assumptions:** `5%` of `X` (`5,000` rows/day at illustrative `X = 100,000`) is reserved for post-auth admin operations, hourly cron (`hosting_metrics` + `alert_events`), and cron retention cleanup of non-gateway tables; `95%` (`95,000`) is allocated to accepted gateway traffic. Pre-auth admin requests use 0 D1 writes.
3. **Calculated daily capacity estimates (illustrative `0.95X = 95,000`):**

| Workload / write basis | Writes per accepted request | Estimated accepted requests/day (at illustrative `0.95X = 95,000`) |
|---|---|---|
| Post-limiter `413`/`400`/`404`/`503` (no cleanup / steady state) | 2 / 3 | ~47,500 / ~31,667 |
| Single-attempt success (no cleanup / steady state) | 4 / 6 | ~23,750 / ~15,833 |
| Two-attempt fallback mix (no cleanup / steady state) | 9 / 12 | ~10,556 / ~7,917 |
| Default 3-attempt exhaustion (`N = 3`, no cleanup / steady state) | 15 / 19 | ~6,333 / ~5,000 |
| Default 3-attempt ceiling (`N = 3, R = 1, Q = 1`, no cleanup / steady state) | 17 / 21 | ~5,588 / ~4,524 |
| Schema-max 5-attempt exhaustion (`N = 5`, no cleanup / steady state) | 23 / 29 | ~4,130 / ~3,276 |
| Schema-max 5-attempt ceiling (`N = 5, R = 1`, no cleanup / steady state) | 24 / 30 | ~3,958 / ~3,167 |
| Schema-max 5-attempt ceiling + `gw_daily` + `Q` (no cleanup / steady state) | 26 / 32 | ~3,654 / ~2,969 |

Conclusions:

- **Theoretical best-case (not a planning target):** ~23.8k provider-calling requests/day (`N = 1`, before cleanup). Post-limiter validation/size abuse still consumes 2–3 writes/request (~31.7k–47.5k/day).
- **Realistic steady state:** roughly **5k–16k accepted requests/day** under default `max_total_attempts = 3` (typical mixed load **8k–12k/day**), dropping to **~3.0k–4.1k/day** under sustained 5-attempt worst-case fallback.
- D1 row writes bind **before** Workers request limits on the Free plan. Raising `max_total_attempts` from 3 to 5 cuts worst-case capacity by ~35% and is warned in the routing UI.

### 7.4 Background, cron, and admin writes (within the 5% reserve)

| Operation | Approximate D1 row writes | Notes |
|---|---|---|
| Pre-auth admin traffic (`401`/`429`) | **0** | Bounded per-isolate memory IP limiter + optional Edge WAF + in-memory SHA-256 verify |
| Post-auth admin read | **1** | `admin:global` D1 limiter window only |
| Post-auth admin CRUD write | **3–5** | `admin:global` limiter (1) + resource row(s) + `audit_events` (1) |
| Admin backup/import | up to 1 per imported row + 1 limiter | Explicit owner action; can exhaust daily budget; UI warns |
| Dashboard refresh | 1 limiter, 0–2 alert dedupe | Reads dominate |
| Hourly cron (`hosting_metrics` + alerts) | ~5–20/hour (~120–480/day) | Plus ~120–480/day steady-state `hosting_metrics` deletes after 30 days (~240–960/day total) |
| Daily retention cleanup (`usage_events` + `gateway_requests`) | amortized `+(N+1)` per accepted request | Included in gateway steady-state column above |
| Expired `rate_limit_windows` cleanup | < 0.01 per request | One delete per expired scope/window after `expires_at` |
| `last_used_at` updates | throttled to 1/hour per key/credential | Negligible per request |

Combined hourly cron + `hosting_metrics` cleanup + modest owner admin activity (~300–1,200 writes/day) fits well within the illustrative 5% reserve (`5,000` writes/day) specifically because pre-auth admin requests perform **0** D1 writes.

### 7.5 Cost safety

- No paid plan, paid binding, or paid resource is enabled by default.
- If the configured/observed write limit is reached, the gateway returns a safe `503 service_unavailable` (owner-configurable guard), and an alert is raised. The admin API remains available for diagnosis only while D1 is reachable and subject to its own rate limiter. RelayNest never upgrades automatically.
- Owners who need higher capacity must explicitly choose a paid plan and update the verified limits in settings.

---

### 7.6 Post-`0005_accounts.sql` Physical Write & Query Accounting (Metrics A, B, C)

Following `0005_accounts.sql` and Stage 4 `db.batch()` consolidation:

- **Metric A (D1 API calls per Worker invocation):** Worst-case `N = 5` half-open outage path (`4` probe failures + `1` winning probe) uses `21–22` D1 API calls without write-budget guard and `<= 25` warm / `<= 26` cold-day with write-budget guard enabled (safely below the 50 queries-per-invocation Cloudflare Workers Free ceiling). Settings are loaded once per gateway request via a single `SELECT * FROM settings` query.
- **Metric B (SQL `totalChanges`):** Worst-case `N = 5` uses `<= 49` (guard off) / `<= 51` (guard on) logical row changes.
- **Metric C (`W_max` worst-case physical `rows_written` reservation):** Accounts for B-tree table + secondary index write amplification (`usage_events = 8`, `usage_daily = 5`, `credentials = 5`, `credentials_quota_snapshots = 4`, `model_account_eligibility = 3`, `winAttemptMax = 38` including half-open probe leases): `W_max(N=5, M=2, non-streaming) = 168` physical writes. See `ACCOUNT_MIGRATION_AND_RECOVERY.md` for full table breakdown.

---

## 8. KV namespace design

| Key | Value | TTL | Invalidation |
|---|---|---|---|
| `models:public:v1` | `{"updated_at":...,"data":[{id, object, created, owned_by}]}` | 300 s | Delete on provider, model, fallback-group, or routing-policy (`free_only` / `auto_routing_enabled`) writes, and on non-dry-run backup import |
| `meta:build:v1` | build/version metadata for diagnostics | 3600 s | redeploy |

KV is never used for security decisions, rate limits, cooldowns, or usage counters.

---

## 9. Backup / export mapping

| Table | Non-secret export | Encrypted full backup |
|---|---|---|
| providers | yes (no credential refs) | yes |
| accounts | yes (`schema_version = 2`, labels/priorities/enabled) | yes |
| credentials | metadata only (label, provider, `account_id`, fingerprint, flags; `credential_restore_supported = false` in `v2` non-secret export) | encrypted secret blobs re-encrypted with backup password |
| fallback_groups | yes | yes |
| models | yes (`eligibility_mode`) | yes |
| model_account_eligibility | yes (`schema_version = 2`) | yes |
| routing_policies | yes | yes |
| gateway_clients | **no hashes**; labels/flags only | key hashes included (cannot recover plaintext) |
| gateway_requests / usage_* | optional aggregate export | optional |
| rate_limit_windows | no | no |
| settings / alerts / audit | settings yes; audit optional | settings yes |

Secrets are never exported in plaintext, and RelayNest key plaintext is unrecoverable by design.
