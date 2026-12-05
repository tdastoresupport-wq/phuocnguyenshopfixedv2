-- ==============================================================================
-- Migration 0027: Real Challenge, Replay Defense & Rate-Limit Abuse Control
-- Phase 05: Real Challenge, Rate Limiting & Abuse Control Engine
--
-- Mục tiêu:
-- - Lưu trữ challenge nonce dùng một lần (hashed), gắn chặt với IP quan sát được
--   (`CF-Connecting-IP`), context trình duyệt/session và TTL ngắn.
-- - Chống replay Turnstile `cf-turnstile-response` xuyên endpoint/hành động (`security_turnstile_replays`).
-- - Quản lý clearance proof sau khi vượt challenge thành công (`security_challenge_clearances`),
--   hỗ trợ cả single-use lẫn bounded short-TTL session clearance và thu hồi tức thì.
-- ==============================================================================

CREATE TABLE IF NOT EXISTS security_challenges (
  id TEXT PRIMARY KEY,
  challenge_token_hash TEXT NOT NULL UNIQUE,
  ip_address TEXT NOT NULL,
  action TEXT NOT NULL DEFAULT 'security_challenge',
  route_bucket TEXT NOT NULL DEFAULT 'global',
  binding_hash TEXT NOT NULL,
  challenge_mode TEXT NOT NULL DEFAULT 'turnstile_worker_challenge' CHECK (
    challenge_mode IN ('turnstile_worker_challenge', 'cloudflare_managed_challenge', 'not_configured')
  ),
  status TEXT NOT NULL DEFAULT 'issued' CHECK (
    status IN ('issued', 'verified', 'expired', 'revoked', 'failed')
  ),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  single_use_clearance INTEGER NOT NULL DEFAULT 0 CHECK (single_use_clearance IN (0, 1)),
  turnstile_token_hash TEXT,
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  verified_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_security_challenges_expires
  ON security_challenges(expires_at);

CREATE INDEX IF NOT EXISTS idx_security_challenges_ip_status
  ON security_challenges(ip_address, status, expires_at DESC);

CREATE TABLE IF NOT EXISTS security_challenge_clearances (
  id TEXT PRIMARY KEY,
  clearance_token_hash TEXT NOT NULL UNIQUE,
  challenge_id TEXT NOT NULL,
  ip_address TEXT NOT NULL,
  binding_hash TEXT NOT NULL,
  action TEXT NOT NULL DEFAULT 'security_challenge',
  max_uses INTEGER,
  use_count INTEGER NOT NULL DEFAULT 0,
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  revoke_reason TEXT,
  last_used_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_security_clearances_expires
  ON security_challenge_clearances(expires_at);

CREATE INDEX IF NOT EXISTS idx_security_clearances_ip_active
  ON security_challenge_clearances(ip_address, revoked_at, expires_at DESC);

CREATE TABLE IF NOT EXISTS security_turnstile_replays (
  token_hash TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  ip_address TEXT,
  challenge_id TEXT,
  consumed_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_security_turnstile_replays_expires
  ON security_turnstile_replays(expires_at);
