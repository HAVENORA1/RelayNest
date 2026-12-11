-- RelayNest Phase A/D1 Write Guard migration (0004_d1_write_budget.sql)
-- Adds durable UTC-daily write budget accounting and per-request lease reservations
-- so long-running SSE requests retain budget and crashed Workers are recovered safely.

CREATE TABLE IF NOT EXISTS d1_write_budget_daily (
  utc_date            TEXT PRIMARY KEY,
  reserved_writes     INTEGER NOT NULL DEFAULT 0 CHECK (reserved_writes >= 0),
  observed_writes     INTEGER NOT NULL DEFAULT 0 CHECK (observed_writes >= 0),
  estimated_writes    INTEGER NOT NULL DEFAULT 0 CHECK (estimated_writes >= 0),
  highest_stage_alert INTEGER NOT NULL DEFAULT 0 CHECK (highest_stage_alert IN (0,75,85,95)),
  updated_at          INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS d1_write_reservations (
  id                  TEXT PRIMARY KEY,
  request_id          TEXT NOT NULL,
  utc_date            TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'active'
                      CHECK (status IN ('active','reconciled','recovered')),
  reserved_writes     INTEGER NOT NULL CHECK (reserved_writes >= 0),
  heartbeats_writes   INTEGER NOT NULL DEFAULT 0 CHECK (heartbeats_writes >= 0),
  stage_alert_claimed INTEGER NOT NULL DEFAULT 0 CHECK (stage_alert_claimed IN (0,75,85,95)),
  is_streaming        INTEGER NOT NULL DEFAULT 0 CHECK (is_streaming IN (0,1)),
  expires_at          INTEGER NOT NULL,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  closed_at           INTEGER
);

CREATE INDEX IF NOT EXISTS idx_d1_write_reservations_recover
  ON d1_write_reservations(status, expires_at);
