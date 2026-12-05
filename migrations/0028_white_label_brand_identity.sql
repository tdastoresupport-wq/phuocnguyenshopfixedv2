-- ==============================================================================
-- Migration 0028: White-label brand identity and Phuoc Nguyen Store defaults
-- Publicly readable brand settings only; credentials remain Cloudflare Secrets.
-- ==============================================================================

INSERT INTO site_settings (id, setting_key, setting_value, setting_type, updated_at)
VALUES
  ('set_wl_store_name', 'store_name', 'Phước Nguyễn Store', 'string', datetime('now')),
  ('set_wl_store_slogan', 'store_slogan', 'Sản phẩm số chất lượng • Giao dịch minh bạch', 'string', datetime('now')),
  ('set_wl_store_description', 'store_description', 'Phước Nguyễn Store - cửa hàng sản phẩm số với trải nghiệm mua sắm rõ ràng, hỗ trợ tận tâm và giao dịch minh bạch.', 'string', datetime('now')),
  ('set_wl_meta_title', 'meta_title', 'Phước Nguyễn Store — Sản phẩm số chất lượng', 'string', datetime('now')),
  ('set_wl_meta_description', 'meta_description', 'Khám phá sản phẩm số tại Phước Nguyễn Store. Thông tin rõ ràng, hỗ trợ tận tâm và trải nghiệm mua sắm thuận tiện.', 'string', datetime('now')),
  ('set_wl_footer_text', 'footer_text', '© 2026 Phước Nguyễn Store. Bảo lưu mọi quyền.', 'string', datetime('now')),
  ('set_wl_brand_primary', 'brand_primary', '#1268b2', 'string', datetime('now')),
  ('set_wl_brand_primary_hover', 'brand_primary_hover', '#0f65b1', 'string', datetime('now')),
  ('set_wl_brand_accent', 'brand_accent', '#58c9ff', 'string', datetime('now')),
  ('set_wl_brand_logo', 'brand_logo_url', '/assets/images/brand/phuoc-nguyen-store-logo.svg', 'string', datetime('now')),
  ('set_wl_brand_favicon', 'brand_favicon_url', '/assets/images/brand/favicon.svg', 'string', datetime('now'))
ON CONFLICT(setting_key) DO UPDATE SET
  setting_value = excluded.setting_value,
  setting_type = excluded.setting_type,
  updated_at = datetime('now');
