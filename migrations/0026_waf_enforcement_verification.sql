-- ==============================================================================
-- Migration 0026: Cloudflare WAF Real Rule & Edge Enforcement Verification
-- Phase 04: Real Cloudflare WAF Enforcement Verification
--
-- Mục tiêu:
-- - Phân tách rạch ròi giữa đồng bộ item lên Cloudflare IP List (`waf_sync_status`)
--   với trạng thái xác minh thực thi thật trên Cloudflare Edge Rule (`enforcement_state`).
-- - Lưu lịch sử/snapshot xác minh Rule, Phase (`http_request_firewall_custom`),
--   Action, Expression (`ip.src in $<list_name>`), Zone ID và Ruleset ID (masked).
-- - Thiết kế additive hoàn toàn tương thích dữ liệu Migration 0024 hiện hữu.
-- ==============================================================================

CREATE TABLE IF NOT EXISTS security_waf_block_verifications (
  block_id TEXT PRIMARY KEY,
  enforcement_state TEXT NOT NULL DEFAULT 'not_configured' CHECK (
    enforcement_state IN (
      'not_configured',
      'syncing',
      'list_item_exists',
      'rule_unverified',
      'edge_enforced',
      'failed',
      'revoked',
      'expired'
    )
  ),
  list_id TEXT,
  list_name TEXT,
  zone_id TEXT,
  ruleset_id TEXT,
  rule_id TEXT,
  waf_list_item_id TEXT,
  list_verified INTEGER NOT NULL DEFAULT 0 CHECK (list_verified IN (0, 1)),
  rule_verified INTEGER NOT NULL DEFAULT 0 CHECK (rule_verified IN (0, 1)),
  waf_protected INTEGER NOT NULL DEFAULT 0 CHECK (waf_protected IN (0, 1)),
  failure_code TEXT,
  failure_reason TEXT,
  list_verified_at TEXT,
  rule_verified_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_security_waf_block_verifications_state
  ON security_waf_block_verifications(enforcement_state, updated_at DESC);

CREATE TABLE IF NOT EXISTS security_waf_verification_snapshots (
  id TEXT PRIMARY KEY,
  list_id_masked TEXT,
  list_name TEXT,
  zone_id_masked TEXT,
  ruleset_id_masked TEXT,
  rule_id_masked TEXT,
  enforcement_state TEXT NOT NULL CHECK (
    enforcement_state IN (
      'not_configured',
      'syncing',
      'list_item_exists',
      'rule_unverified',
      'edge_enforced',
      'failed',
      'revoked',
      'expired'
    )
  ),
  rule_phase TEXT,
  rule_action TEXT,
  rule_enabled INTEGER,
  expression_valid INTEGER NOT NULL DEFAULT 0 CHECK (expression_valid IN (0, 1)),
  list_exists INTEGER NOT NULL DEFAULT 0 CHECK (list_exists IN (0, 1)),
  rule_exists INTEGER NOT NULL DEFAULT 0 CHECK (rule_exists IN (0, 1)),
  waf_protected INTEGER NOT NULL DEFAULT 0 CHECK (waf_protected IN (0, 1)),
  failure_code TEXT,
  failure_reason TEXT,
  verified_at TEXT,
  updated_at TEXT NOT NULL
);
