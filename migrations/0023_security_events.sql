-- ==============================================================================
-- Migration 0022: Security Events Audit Table & Retention Indexes
-- Defense-in-depth integration for ZevX Store (SECURITY_DB / DB)
-- Retention target: 7 days via scheduled cleanup handler.
-- ==============================================================================

CREATE TABLE IF NOT EXISTS security_events (
  id TEXT PRIMARY KEY,
  occurred_at TEXT NOT NULL,
  event_type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'medium',
  ip_address TEXT,
  ray_id TEXT,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  user_agent TEXT,
  details_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_security_events_occurred_at
  ON security_events (occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_security_events_ip_time
  ON security_events (ip_address, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_security_events_type_time
  ON security_events (event_type, occurred_at DESC);
