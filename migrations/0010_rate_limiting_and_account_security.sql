-- ==============================================================================
-- Migration 0010: Persistent Rate Limiting & Account Security
-- Phase 06: User Authentication & Account Management Engineering
-- ==============================================================================

-- Bảng rate_limits: Giới hạn tần suất request bền vững tại Cloudflare D1
-- Thay thế hoàn toàn in-memory state, hoạt động đồng bộ trên toàn bộ mạng lưới Edge
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  first_request_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_request_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_expires ON rate_limits(expires_at);
CREATE INDEX IF NOT EXISTS idx_rate_limits_action_expires ON rate_limits(action, expires_at);
CREATE INDEX IF NOT EXISTS idx_orders_user_created ON orders(user_id, created_at DESC);
