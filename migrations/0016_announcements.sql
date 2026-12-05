-- ==============================================================================
-- Migration 0016: Create Announcements & Promotional Campaigns Table
-- ZevX Store — High-End Announcement & Campaign Popup System
-- ==============================================================================

CREATE TABLE IF NOT EXISTS announcements (
  id TEXT PRIMARY KEY,
  internal_name TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  image_url TEXT NOT NULL,
  image_alt TEXT,
  badge_text TEXT,
  cta_enabled INTEGER NOT NULL DEFAULT 0 CHECK(cta_enabled IN (0, 1)),
  cta_label TEXT,
  cta_url TEXT,
  cta_target TEXT NOT NULL DEFAULT '_self' CHECK(cta_target IN ('_self', '_blank')),
  display_scope TEXT NOT NULL DEFAULT 'all_pages' CHECK(display_scope IN ('all_pages', 'storefront_only')),
  frequency TEXT NOT NULL DEFAULT 'every_visit' CHECK(frequency IN ('every_visit', 'every_page_load', 'once_per_session', 'once_per_day', 'once_per_announcement', 'always')),
  audience TEXT NOT NULL DEFAULT 'all' CHECK(audience IN ('all', 'guests_only', 'users_only')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft', 'published', 'scheduled', 'disabled', 'expired')),
  priority INTEGER NOT NULL DEFAULT 0,
  start_at TEXT,
  end_at TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
  impression_count INTEGER NOT NULL DEFAULT 0 CHECK(impression_count >= 0),
  dismiss_count INTEGER NOT NULL DEFAULT 0 CHECK(dismiss_count >= 0),
  cta_click_count INTEGER NOT NULL DEFAULT 0 CHECK(cta_click_count >= 0),
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Chỉ mục tối ưu cho truy vấn storefront và admin
CREATE INDEX IF NOT EXISTS idx_announcements_status ON announcements(status);
CREATE INDEX IF NOT EXISTS idx_announcements_priority ON announcements(priority DESC);
CREATE INDEX IF NOT EXISTS idx_announcements_schedule ON announcements(start_at, end_at);
CREATE INDEX IF NOT EXISTS idx_announcements_created ON announcements(created_at DESC);

-- Chèn chiến dịch chào mừng chính thức đầu tiên của ZevX Store
INSERT OR IGNORE INTO announcements (
  id,
  internal_name,
  title,
  description,
  image_url,
  image_alt,
  badge_text,
  cta_enabled,
  cta_label,
  cta_url,
  cta_target,
  display_scope,
  frequency,
  audience,
  status,
  priority,
  start_at,
  end_at,
  version,
  created_at,
  updated_at
) VALUES (
  'ann_welcome_zevx_2026',
  'Chiến dịch Chào mừng & Trải nghiệm ZevX Store 2026',
  'Chào Mừng Đến Với ZevX Store',
  'Hệ thống thương mại số gaming hàng đầu. Khám phá kho tài khoản Blox Fruits, Gamepasses, Roblox Items và Dịch vụ Cày thuê uy tín với thanh toán VietQR tự động 24/7.',
  '/assets/images/banners/announcement-welcome.webp',
  'Banner chiến dịch chào mừng ZevX Store',
  'CHÍNH HÃNG & BẢO MẬT',
  1,
  'Khám Phá Cửa Hàng Ngay',
  '/products.html',
  '_self',
  'all_pages',
  'every_visit',
  'all',
  'published',
  10,
  datetime('now', '-1 day'),
  datetime('now', '+365 days'),
  1,
  datetime('now'),
  datetime('now')
);
