-- RelayNest Account Architecture migration (0005_accounts.sql)
-- Introduces provider-scoped Accounts, 1:1 isolated legacy backfill (never merging credentials),
-- ON DELETE RESTRICT + composite (account_id, provider_id) credential lock,
-- Model account eligibility modes + invariant triggers, nullable historical account attribution,
-- usage_daily '__legacy_unknown__' preservation, and max_per_provider_attempts range 1..5.
-- Preserves 0004_d1_write_budget.sql (d1_write_budget_daily, d1_write_reservations) untouched.

-- 1. Create accounts table + uniqueness, composite FK lock, routing & circuit indexes
CREATE TABLE IF NOT EXISTS accounts (
  id                         TEXT PRIMARY KEY,
  provider_id                TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  label                      TEXT NOT NULL,
  owner_note                 TEXT,
  priority                   INTEGER NOT NULL DEFAULT 100 CHECK (priority BETWEEN 1 AND 10000),
  enabled                    INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  health_status              TEXT NOT NULL DEFAULT 'unknown'
                             CHECK (health_status IN ('healthy','degraded','cooldown','invalid','unknown')),
  circuit_open_until         INTEGER,
  half_open_probe_token      TEXT,
  half_open_probe_expires_at INTEGER,
  consecutive_failures       INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  last_failure_at            INTEGER,
  last_used_at               INTEGER,
  last_error_code            TEXT,
  last_health_check_at       INTEGER,
  created_at                 INTEGER NOT NULL,
  updated_at                 INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_accounts_provider_label ON accounts(provider_id, lower(label));
CREATE UNIQUE INDEX IF NOT EXISTS ux_accounts_id_provider ON accounts(id, provider_id);
CREATE INDEX IF NOT EXISTS idx_accounts_provider_enabled ON accounts(provider_id, enabled, priority, id);
CREATE INDEX IF NOT EXISTS idx_accounts_circuit ON accounts(circuit_open_until, half_open_probe_expires_at);

-- 2. Backfill 1 isolated synthetic legacy Account per existing Credential (NEVER merge credentials)
INSERT INTO accounts (
  id,
  provider_id,
  label,
  owner_note,
  priority,
  enabled,
  health_status,
  circuit_open_until,
  half_open_probe_token,
  half_open_probe_expires_at,
  consecutive_failures,
  last_failure_at,
  last_used_at,
  last_error_code,
  last_health_check_at,
  created_at,
  updated_at
)
SELECT
  'acct_leg_' || c.id,
  c.provider_id,
  'Legacy account '
    || ROW_NUMBER() OVER (PARTITION BY c.provider_id ORDER BY c.created_at ASC, c.id ASC)
    || ' (' || substr(c.label, 1, 48) || ')',
  'Isolated 1:1 legacy account created during migration 0005 for credential ' || c.id,
  100,
  1,
  'unknown',
  NULL,
  NULL,
  NULL,
  0,
  NULL,
  c.last_used_at,
  NULL,
  NULL,
  c.created_at,
  c.updated_at
FROM credentials c
WHERE NOT EXISTS (
  SELECT 1 FROM accounts a WHERE a.id = 'acct_leg_' || c.id
);

-- 3. Rebuild credentials with account_id NOT NULL ON DELETE RESTRICT + composite (account_id, provider_id) FK
CREATE TABLE credentials_new (
  id                     TEXT PRIMARY KEY,
  provider_id            TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  account_id             TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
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
  updated_at             INTEGER NOT NULL,
  FOREIGN KEY (account_id, provider_id) REFERENCES accounts(id, provider_id) ON DELETE RESTRICT
);

INSERT INTO credentials_new (
  id, provider_id, account_id, label, encrypted_secret, encryption_key_version,
  key_fingerprint, enabled, health_status, cooldown_until, consecutive_failures,
  last_used_at, last_error_code, last_tested_at, created_at, updated_at
)
SELECT
  id, provider_id, 'acct_leg_' || id, label, encrypted_secret, encryption_key_version,
  key_fingerprint, enabled, health_status, cooldown_until, consecutive_failures,
  last_used_at, last_error_code, last_tested_at, created_at, updated_at
FROM credentials;

DROP TABLE credentials;
ALTER TABLE credentials_new RENAME TO credentials;

CREATE INDEX IF NOT EXISTS idx_credentials_provider ON credentials(provider_id, enabled);
CREATE INDEX IF NOT EXISTS idx_credentials_cooldown ON credentials(cooldown_until);
CREATE INDEX IF NOT EXISTS idx_credentials_account ON credentials(account_id, enabled);

-- 4. Model eligibility mode + model_account_eligibility join table + invariant triggers
ALTER TABLE models ADD COLUMN eligibility_mode TEXT NOT NULL DEFAULT 'all_accounts'
  CHECK (eligibility_mode IN ('all_accounts','selected_accounts'));

CREATE TABLE IF NOT EXISTS model_account_eligibility (
  model_id   TEXT NOT NULL REFERENCES models(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (model_id, account_id)
);

CREATE INDEX IF NOT EXISTS idx_mae_account ON model_account_eligibility(account_id);

CREATE TRIGGER IF NOT EXISTS trg_mae_same_provider_ins
BEFORE INSERT ON model_account_eligibility
WHEN (SELECT provider_id FROM models WHERE id = NEW.model_id)
  IS NOT (SELECT provider_id FROM accounts WHERE id = NEW.account_id)
BEGIN
  SELECT RAISE(ABORT, 'mae_provider_mismatch');
END;

CREATE TRIGGER IF NOT EXISTS trg_mae_same_provider_upd
BEFORE UPDATE ON model_account_eligibility
WHEN (SELECT provider_id FROM models WHERE id = NEW.model_id)
  IS NOT (SELECT provider_id FROM accounts WHERE id = NEW.account_id)
BEGIN
  SELECT RAISE(ABORT, 'mae_provider_mismatch');
END;

CREATE TRIGGER IF NOT EXISTS trg_models_selected_nonempty_ins
BEFORE INSERT ON models
WHEN NEW.eligibility_mode = 'selected_accounts'
  AND NOT EXISTS (SELECT 1 FROM model_account_eligibility WHERE model_id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'selected_accounts_empty_eligibility');
END;

CREATE TRIGGER IF NOT EXISTS trg_models_selected_nonempty_upd
BEFORE UPDATE OF eligibility_mode ON models
WHEN NEW.eligibility_mode = 'selected_accounts'
  AND NOT EXISTS (SELECT 1 FROM model_account_eligibility WHERE model_id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'selected_accounts_empty_eligibility');
END;

CREATE TRIGGER IF NOT EXISTS trg_mae_no_empty_del
AFTER DELETE ON model_account_eligibility
WHEN EXISTS (
  SELECT 1 FROM models m
  WHERE m.id = OLD.model_id
    AND m.eligibility_mode = 'selected_accounts'
    AND NOT EXISTS (SELECT 1 FROM model_account_eligibility m2 WHERE m2.model_id = m.id)
)
BEGIN
  SELECT RAISE(ABORT, 'selected_accounts_empty_eligibility');
END;

-- 5. Usage & Quota historical attribution (preserve NULL / '__legacy_unknown__', never fabricate)
ALTER TABLE usage_events ADD COLUMN account_id TEXT;
CREATE INDEX IF NOT EXISTS idx_usage_events_account_time ON usage_events(account_id, created_at);

ALTER TABLE quota_snapshots ADD COLUMN account_id TEXT;
CREATE INDEX IF NOT EXISTS idx_quota_snapshots_account ON quota_snapshots(account_id, metric, observed_at);

CREATE TABLE usage_daily_new (
  date                      TEXT NOT NULL,
  provider_id               TEXT NOT NULL,
  account_id                TEXT,
  account_bucket            TEXT NOT NULL DEFAULT '__legacy_unknown__',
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
  PRIMARY KEY (date, provider_id, account_bucket, credential_id)
);

INSERT INTO usage_daily_new (
  date, provider_id, account_id, account_bucket, credential_id,
  attempts_count, success_count, failure_count, provider_rate_limit_count,
  provider_input_tokens, provider_output_tokens, provider_total_tokens,
  estimated_input_tokens, estimated_output_tokens, estimated_total_tokens,
  updated_at
)
SELECT
  date, provider_id, NULL, '__legacy_unknown__', credential_id,
  attempts_count, success_count, failure_count, provider_rate_limit_count,
  provider_input_tokens, provider_output_tokens, provider_total_tokens,
  estimated_input_tokens, estimated_output_tokens, estimated_total_tokens,
  updated_at
FROM usage_daily;

DROP TABLE usage_daily;
ALTER TABLE usage_daily_new RENAME TO usage_daily;

CREATE INDEX IF NOT EXISTS idx_usage_daily_provider ON usage_daily(provider_id, date);
CREATE INDEX IF NOT EXISTS idx_usage_daily_account ON usage_daily(account_id, date);
CREATE INDEX IF NOT EXISTS idx_usage_daily_cred_date ON usage_daily(credential_id, date);

-- 6. Rebuild routing_policies raising max_per_provider_attempts range to 1..5 while keeping default 1
CREATE TABLE routing_policies_new (
  id                          TEXT PRIMARY KEY,
  name                        TEXT NOT NULL,
  selection_strategy          TEXT NOT NULL DEFAULT 'priority'
                              CHECK (selection_strategy IN ('priority','round_robin','least_recently_used','least_observed_usage')),
  free_only                   INTEGER NOT NULL DEFAULT 1 CHECK (free_only IN (0,1)),
  auto_routing_enabled        INTEGER NOT NULL DEFAULT 1 CHECK (auto_routing_enabled IN (0,1)),
  max_total_attempts          INTEGER NOT NULL DEFAULT 3 CHECK (max_total_attempts BETWEEN 1 AND 5),
  max_per_provider_attempts   INTEGER NOT NULL DEFAULT 1 CHECK (max_per_provider_attempts BETWEEN 1 AND 5),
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

INSERT INTO routing_policies_new (
  id, name, selection_strategy, free_only, auto_routing_enabled,
  max_total_attempts, max_per_provider_attempts, request_timeout_ms,
  cooldown_seconds, circuit_failure_threshold, circuit_window_seconds,
  circuit_cooldown_seconds, retry_policy_json, is_active, created_at, updated_at
)
SELECT
  id, name, selection_strategy, free_only, auto_routing_enabled,
  max_total_attempts, max_per_provider_attempts, request_timeout_ms,
  cooldown_seconds, circuit_failure_threshold, circuit_window_seconds,
  circuit_cooldown_seconds, retry_policy_json, is_active, created_at, updated_at
FROM routing_policies;

DROP TABLE routing_policies;
ALTER TABLE routing_policies_new RENAME TO routing_policies;

-- 7. Bump default backup schema version to v2 (account-aware non-secret backup)
UPDATE settings SET value_json = '2'
WHERE key = 'backup.schema_version' AND value_json = '1';
