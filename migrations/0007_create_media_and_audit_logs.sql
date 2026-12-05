-- ==============================================================================
-- Migration 0007: Create Media Assets & Admin Audit Logs
-- Phase 02: Database & Backend Core Engineering
-- ==============================================================================

-- Bảng media_assets: Quản lý metadata của file tải lên Cloudflare R2
CREATE TABLE IF NOT EXISTS media_assets (
  id TEXT PRIMARY KEY,
  file_name TEXT NOT NULL,
  object_key TEXT UNIQUE NOT NULL,
  public_url TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  file_size INTEGER NOT NULL CHECK(file_size >= 0),
  width INTEGER,
  height INTEGER,
  category TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Bảng admin_audit_logs: Nhật ký hoạt động quản trị (Không ghi password hay token bí mật)
CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id TEXT PRIMARY KEY,
  admin_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT,
  details_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
