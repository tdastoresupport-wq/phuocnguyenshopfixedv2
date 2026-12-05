-- Migration 0024: ZevX Security Center (IP Blocklist, Risk Policy, Event Review & Cloudflare WAF Sync Logs)
-- Nguyên tắc thiết kế:
-- - Tách khỏi bảng security_events để quá trình dọn log 7 ngày không xóa trạng thái block hoặc lịch sử rà soát.
-- - Chỉ lưu IP/CIDR phòng thủ, ngưỡng risk/confidence, trạng thái đồng bộ Cloudflare WAF và lý do quản trị; không lưu token/secret/raw payload.

CREATE TABLE IF NOT EXISTS security_ip_blocks (
  id TEXT PRIMARY KEY,
  target TEXT NOT NULL,
  scope_type TEXT NOT NULL DEFAULT 'ip' CHECK (scope_type IN ('ip', 'cidr')),
  action_mode TEXT NOT NULL DEFAULT 'block' CHECK (action_mode IN ('block', 'challenge', 'rate_limit')),
  source_type TEXT NOT NULL DEFAULT 'manual' CHECK (source_type IN ('manual', 'auto_risk', 'imported')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'revoked')),
  reason TEXT NOT NULL,
  risk_score INTEGER NOT NULL DEFAULT 0,
  confidence REAL NOT NULL DEFAULT 1.0,
  waf_sync_status TEXT NOT NULL DEFAULT 'not_configured' CHECK (
    waf_sync_status IN ('not_configured', 'pending', 'syncing', 'synced', 'failed', 'expired')
  ),
  waf_provider TEXT NOT NULL DEFAULT 'cloudflare_ip_list',
  waf_list_id TEXT,
  waf_rule_id TEXT,
  waf_list_item_id TEXT,
  waf_last_error TEXT,
  waf_synced_at TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT,
  revoked_by TEXT,
  revoked_at TEXT,
  revoke_reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_security_ip_blocks_status_expires
  ON security_ip_blocks(status, expires_at);

CREATE INDEX IF NOT EXISTS idx_security_ip_blocks_target_status
  ON security_ip_blocks(target, status);

CREATE INDEX IF NOT EXISTS idx_security_ip_blocks_waf_sync
  ON security_ip_blocks(waf_sync_status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_security_ip_blocks_created
  ON security_ip_blocks(created_at DESC);

CREATE TABLE IF NOT EXISTS security_event_reviews (
  event_id TEXT PRIMARY KEY,
  review_status TEXT NOT NULL DEFAULT 'new' CHECK (
    review_status IN ('new', 'investigating', 'confirmed_malicious', 'false_positive', 'resolved')
  ),
  disposition TEXT,
  notes TEXT,
  reviewed_by TEXT,
  reviewed_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_security_event_reviews_status
  ON security_event_reviews(review_status, updated_at DESC);

CREATE TABLE IF NOT EXISTS security_policies (
  id TEXT PRIMARY KEY,
  auto_block_enabled INTEGER NOT NULL DEFAULT 1,
  challenge_threshold INTEGER NOT NULL DEFAULT 45,
  rate_limit_threshold INTEGER NOT NULL DEFAULT 25,
  temp_block_threshold INTEGER NOT NULL DEFAULT 75,
  temp_block_duration_minutes INTEGER NOT NULL DEFAULT 15,
  max_auto_block_duration_minutes INTEGER NOT NULL DEFAULT 60,
  retention_days INTEGER NOT NULL DEFAULT 7,
  allowlist_cidrs_json TEXT NOT NULL DEFAULT '[]',
  protected_prefixes_json TEXT NOT NULL DEFAULT '["/api/webhooks/","/api/v1/webhooks/","/api/health","/api/v1/health/schema"]',
  single_probe_never_blocks INTEGER NOT NULL DEFAULT 1,
  updated_by TEXT,
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO security_policies (
  id,
  auto_block_enabled,
  challenge_threshold,
  rate_limit_threshold,
  temp_block_threshold,
  temp_block_duration_minutes,
  max_auto_block_duration_minutes,
  retention_days,
  allowlist_cidrs_json,
  protected_prefixes_json,
  single_probe_never_blocks,
  updated_by,
  updated_at
) VALUES (
  'default',
  1,
  45,
  25,
  75,
  15,
  60,
  7,
  '[]',
  '["/api/webhooks/","/api/v1/webhooks/","/api/health","/api/v1/health/schema"]',
  1,
  'system_migration_0024',
  '2026-11-13T00:00:00.000Z'
);

CREATE TABLE IF NOT EXISTS security_waf_sync_logs (
  id TEXT PRIMARY KEY,
  block_id TEXT,
  target TEXT NOT NULL,
  operation TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'cloudflare_ip_list',
  status TEXT NOT NULL CHECK (status IN ('synced', 'failed', 'not_configured', 'skipped')),
  http_status INTEGER,
  waf_list_item_id TEXT,
  message TEXT,
  triggered_by TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_security_waf_sync_logs_created
  ON security_waf_sync_logs(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_security_waf_sync_logs_block
  ON security_waf_sync_logs(block_id, created_at DESC);
