-- RelayNest Phase 2.1 migration: track provider last_failure_at for circuit_window_seconds
ALTER TABLE providers ADD COLUMN last_failure_at INTEGER;
