-- ==============================================================================
-- Migration 0011: Admin Audit, Media Assets & Review Performance Indexes
-- Phase 07: Admin Control Panel & Store Management Engineering
-- ==============================================================================

-- Indexes cho bảng admin_audit_logs
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_action ON admin_audit_logs(action);
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_resource ON admin_audit_logs(resource_type, resource_id);
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_admin_created ON admin_audit_logs(admin_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_created ON admin_audit_logs(created_at DESC);

-- Indexes cho bảng media_assets
CREATE INDEX IF NOT EXISTS idx_media_assets_category ON media_assets(category);
CREATE INDEX IF NOT EXISTS idx_media_assets_created ON media_assets(created_at DESC);

-- Indexes cho bảng reviews
CREATE INDEX IF NOT EXISTS idx_reviews_status_created ON reviews(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_reviews_rating ON reviews(rating);

-- Indexes cho bảng banners
CREATE INDEX IF NOT EXISTS idx_banners_sort_status ON banners(status, sort_order ASC);
