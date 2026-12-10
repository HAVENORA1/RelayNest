-- RelayNest initial schema (0001_init.sql)
-- All timestamps are Unix epoch milliseconds (UTC).

CREATE TABLE IF NOT EXISTS providers (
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
  timeout_ms            INTEGER NOT NULL DEFAULT 60000 CHECK (timeout_ms BETWEEN 1000 AND 120000),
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

CREATE INDEX IF NOT EXISTS idx_providers_enabled_priority ON providers(enabled, priority, id);

CREATE TABLE IF NOT EXISTS credentials (
  id                     TEXT PRIMARY KEY,
  provider_id            TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  label                  TEXT NOT NULL,
  encrypted_secret       TEXT NOT NULL,
  encryption_key_version INTEGER NOT NULL DEFAULT 1,
  key_fingerprint        TEXT NOT NULL,
  enabled                INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  health_status          TEXT NOT NULL DEFAULT 'unknown'
                         CHECK (health_status IN ('healthy','degraded','cooldown','invalid','unknown')),
  cooldown_until         INTEGER,
  consecutive_failures   INTEGER NOT NULL DEFAULT 0,
  last_used_at           INTEGER,
  last_error_code        TEXT,
  last_tested_at         INTEGER,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_credentials_provider ON credentials(provider_id, enabled);
CREATE INDEX IF NOT EXISTS idx_credentials_cooldown ON credentials(cooldown_until);

CREATE TABLE IF NOT EXISTS fallback_groups (
  id                         TEXT PRIMARY KEY,
  public_id                  TEXT NOT NULL,
  display_name               TEXT NOT NULL,
  required_capabilities_json TEXT NOT NULL DEFAULT '{"text_chat":true}',
  notes                      TEXT,
  enabled                    INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  created_at                 INTEGER NOT NULL,
  updated_at                 INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_fallback_groups_public ON fallback_groups(public_id);
CREATE INDEX IF NOT EXISTS idx_fallback_groups_enabled ON fallback_groups(enabled);

CREATE TABLE IF NOT EXISTS models (
  id                 TEXT PRIMARY KEY,
  provider_id        TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  group_id           TEXT NOT NULL REFERENCES fallback_groups(id) ON DELETE CASCADE,
  upstream_model_id  TEXT NOT NULL,
  display_name       TEXT NOT NULL,
  cost_class         TEXT NOT NULL DEFAULT 'unknown'
                     CHECK (cost_class IN ('free','paid','unknown')),
  enabled            INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  capabilities_json  TEXT NOT NULL DEFAULT '{"text_chat":true,"streaming":false,"params":{}}',
  context_length     INTEGER,
  max_output_tokens  INTEGER,
  metadata_json      TEXT NOT NULL DEFAULT '{}',
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_models_group_provider_upstream ON models(group_id, provider_id, upstream_model_id);
CREATE INDEX IF NOT EXISTS idx_models_group_enabled ON models(group_id, enabled);
CREATE INDEX IF NOT EXISTS idx_models_provider_enabled ON models(provider_id, enabled);

CREATE TABLE IF NOT EXISTS routing_policies (
  id                          TEXT PRIMARY KEY,
  name                        TEXT NOT NULL,
  selection_strategy          TEXT NOT NULL DEFAULT 'priority'
                              CHECK (selection_strategy IN ('priority','round_robin','least_recently_used','least_observed_usage')),
  free_only                   INTEGER NOT NULL DEFAULT 1 CHECK (free_only IN (0,1)),
  auto_routing_enabled        INTEGER NOT NULL DEFAULT 1 CHECK (auto_routing_enabled IN (0,1)),
  max_total_attempts          INTEGER NOT NULL DEFAULT 3 CHECK (max_total_attempts BETWEEN 1 AND 5),
  max_per_provider_attempts   INTEGER NOT NULL DEFAULT 1 CHECK (max_per_provider_attempts BETWEEN 1 AND 2),
  request_timeout_ms          INTEGER NOT NULL DEFAULT 60000 CHECK (request_timeout_ms BETWEEN 5000 AND 120000),
  cooldown_seconds            INTEGER NOT NULL DEFAULT 60 CHECK (cooldown_seconds BETWEEN 5 AND 86400),
  circuit_failure_threshold   INTEGER NOT NULL DEFAULT 5 CHECK (circuit_failure_threshold BETWEEN 1 AND 50),
  circuit_window_seconds      INTEGER NOT NULL DEFAULT 300,
  circuit_cooldown_seconds    INTEGER NOT NULL DEFAULT 300,
  retry_policy_json           TEXT NOT NULL DEFAULT '{}',
  is_active                   INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_at                  INTEGER NOT NULL,
  updated_at                  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS gateway_clients (
  id                 TEXT PRIMARY KEY,
  label              TEXT NOT NULL,
  key_hash           TEXT NOT NULL,
  key_prefix         TEXT NOT NULL,
  key_last4          TEXT NOT NULL,
  enabled            INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  rate_limit_per_min INTEGER CHECK (rate_limit_per_min IS NULL OR rate_limit_per_min >= 1),
  created_at         INTEGER NOT NULL,
  last_used_at       INTEGER,
  revoked_at         INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_gateway_clients_hash ON gateway_clients(key_hash);
CREATE INDEX IF NOT EXISTS idx_gateway_clients_enabled ON gateway_clients(enabled, revoked_at);

CREATE TABLE IF NOT EXISTS gateway_requests (
  id              TEXT PRIMARY KEY,
  client_id       TEXT NOT NULL,
  model_requested TEXT,
  model_resolved  TEXT,
  status          TEXT NOT NULL
                  CHECK (status IN ('success','client_error','provider_error','no_provider','service_error')),
  http_status     INTEGER,
  attempts        INTEGER NOT NULL DEFAULT 0,
  error_code      TEXT,
  duration_ms     INTEGER,
  created_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_gateway_requests_client_time ON gateway_requests(client_id, created_at);
CREATE INDEX IF NOT EXISTS idx_gateway_requests_created ON gateway_requests(created_at);

CREATE TABLE IF NOT EXISTS rate_limit_windows (
  scope        TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  count        INTEGER NOT NULL DEFAULT 0,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (scope, window_start)
);

CREATE INDEX IF NOT EXISTS idx_rate_limit_windows_expires ON rate_limit_windows(expires_at);

CREATE TABLE IF NOT EXISTS usage_events (
  id                    TEXT PRIMARY KEY,
  request_id            TEXT NOT NULL,
  attempt_no            INTEGER NOT NULL DEFAULT 1,
  client_id             TEXT,
  provider_id           TEXT,
  credential_id         TEXT,
  model_group_public_id TEXT,
  model_upstream_id     TEXT,
  status                TEXT NOT NULL CHECK (status IN ('success','error')),
  http_status           INTEGER,
  error_code            TEXT,
  retryable             INTEGER CHECK (retryable IN (0,1)),
  input_tokens          INTEGER,
  output_tokens         INTEGER,
  total_tokens          INTEGER,
  token_source          TEXT NOT NULL DEFAULT 'unavailable'
                        CHECK (token_source IN ('provider_reported','estimated','unavailable')),
  duration_ms           INTEGER,
  created_at            INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_usage_events_created ON usage_events(created_at);
CREATE INDEX IF NOT EXISTS idx_usage_events_client_time ON usage_events(client_id, created_at);
CREATE INDEX IF NOT EXISTS idx_usage_events_provider_time ON usage_events(provider_id, created_at);
CREATE INDEX IF NOT EXISTS idx_usage_events_model_time ON usage_events(model_group_public_id, created_at);
CREATE INDEX IF NOT EXISTS idx_usage_events_request ON usage_events(request_id);

CREATE TABLE IF NOT EXISTS usage_daily (
  date                      TEXT NOT NULL,
  provider_id               TEXT NOT NULL,
  credential_id             TEXT NOT NULL,
  attempts_count            INTEGER NOT NULL DEFAULT 0,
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

CREATE INDEX IF NOT EXISTS idx_usage_daily_provider ON usage_daily(provider_id, date);

CREATE TABLE IF NOT EXISTS quota_snapshots (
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

CREATE INDEX IF NOT EXISTS idx_quota_snapshots_latest ON quota_snapshots(credential_id, metric, observed_at);

CREATE TABLE IF NOT EXISTS hosting_metrics (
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

CREATE INDEX IF NOT EXISTS idx_hosting_metrics_latest ON hosting_metrics(metric_name, observed_at);

CREATE TABLE IF NOT EXISTS alert_events (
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

CREATE INDEX IF NOT EXISTS idx_alert_events_open ON alert_events(resolved_at, created_at);
CREATE INDEX IF NOT EXISTS idx_alert_events_dedupe ON alert_events(dedupe_key, created_at);

CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_events (
  id                  TEXT PRIMARY KEY,
  actor               TEXT NOT NULL,
  action              TEXT NOT NULL,
  resource_type       TEXT NOT NULL,
  resource_id         TEXT,
  safe_metadata_json  TEXT NOT NULL DEFAULT '{}',
  created_at          INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_events_created ON audit_events(created_at);
CREATE INDEX IF NOT EXISTS idx_audit_events_resource ON audit_events(resource_type, resource_id);

CREATE TABLE IF NOT EXISTS rotation_state (
  scope      TEXT PRIMARY KEY,
  last_index INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
