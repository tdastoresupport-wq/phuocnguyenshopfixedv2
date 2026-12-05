-- ==============================================================================
-- Migration 0013: Digital Store Multi-Platform Transformation & Service Management System
-- ZevX Store V2 — Phase 10: Multi-Platform Digital Commerce & Custom Service Center
-- ==============================================================================

-- 1. BẢNG service_groups: Nhóm game/nền tảng dịch vụ do Admin quản lý linh hoạt
CREATE TABLE IF NOT EXISTS service_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT UNIQUE NOT NULL,
  description TEXT,
  icon_url TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'inactive')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 2. BẢNG services: Định nghĩa dịch vụ cày thuê / hỗ trợ đa nền tảng
CREATE TABLE IF NOT EXISTS services (
  id TEXT PRIMARY KEY,
  group_id TEXT REFERENCES service_groups(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  slug TEXT UNIQUE NOT NULL,
  short_description TEXT,
  description TEXT,
  thumbnail_url TEXT,
  included_work TEXT,
  excluded_work TEXT,
  prerequisites TEXT,
  preparation_guide TEXT,
  estimated_delivery_time TEXT,
  pricing_model TEXT NOT NULL DEFAULT 'package' CHECK(pricing_model IN ('fixed', 'package', 'addons_only', 'quote')),
  base_price INTEGER NOT NULL DEFAULT 0 CHECK(base_price >= 0),
  capacity_limit INTEGER NOT NULL DEFAULT 0 CHECK(capacity_limit >= 0), -- 0 = không giới hạn
  current_queue INTEGER NOT NULL DEFAULT 0 CHECK(current_queue >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('draft', 'active', 'paused', 'hidden', 'archived')),
  featured INTEGER NOT NULL DEFAULT 0 CHECK(featured IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 3. BẢNG service_packages: Các gói giá hoặc mốc level/phạm vi do Admin cấu hình
CREATE TABLE IF NOT EXISTS service_packages (
  id TEXT PRIMARY KEY,
  service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  price INTEGER NOT NULL CHECK(price >= 0),
  original_price INTEGER CHECK(original_price IS NULL OR original_price >= price),
  is_default INTEGER NOT NULL DEFAULT 0 CHECK(is_default IN (0, 1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 4. BẢNG service_addons: Tùy chọn cộng thêm (Add-ons) có giá riêng
CREATE TABLE IF NOT EXISTS service_addons (
  id TEXT PRIMARY KEY,
  service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  price INTEGER NOT NULL CHECK(price >= 0),
  is_required INTEGER NOT NULL DEFAULT 0 CHECK(is_required IN (0, 1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 5. BẢNG service_form_fields: Form Builder động - Biểu mẫu câu hỏi theo từng dịch vụ
CREATE TABLE IF NOT EXISTS service_form_fields (
  id TEXT PRIMARY KEY,
  service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  field_name TEXT NOT NULL, -- unique key per service, ví dụ: 'character_name', 'server_region'
  label TEXT NOT NULL,
  field_type TEXT NOT NULL DEFAULT 'text' CHECK(field_type IN ('text', 'textarea', 'number', 'select', 'radio', 'checkbox')),
  placeholder TEXT,
  options_json TEXT, -- Mảng lựa chọn cho select/radio/checkbox
  is_required INTEGER NOT NULL DEFAULT 0 CHECK(is_required IN (0, 1)),
  help_text TEXT,
  validation_regex TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(service_id, field_name)
);

-- 6. BẢNG service_orders: Đơn đặt dịch vụ (Service Jobs) tách biệt với đơn hàng hóa
CREATE TABLE IF NOT EXISTS service_orders (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  service_id TEXT REFERENCES services(id) ON DELETE SET NULL,
  service_name_snapshot TEXT NOT NULL,
  package_id TEXT,
  package_name_snapshot TEXT,
  package_price_snapshot INTEGER NOT NULL DEFAULT 0,
  addons_snapshot_json TEXT, -- Snapshot các add-on đã chọn và giá tại thời điểm đặt
  form_data_json TEXT NOT NULL, -- Dữ liệu form khách hàng đã điền
  total_price INTEGER NOT NULL CHECK(total_price >= 0),
  fulfillment_status TEXT NOT NULL DEFAULT 'awaiting_payment' CHECK(fulfillment_status IN ('awaiting_payment', 'queued', 'assigned', 'in_progress', 'waiting_customer', 'on_hold', 'completed', 'cancelled')),
  assigned_to_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  assigned_to_name TEXT,
  estimated_completion_time TEXT,
  customer_notes TEXT,
  internal_notes TEXT,
  public_notes TEXT,
  completion_proof_url TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 7. BẢNG service_job_history: Lịch sử cập nhật tiến độ công việc dịch vụ
CREATE TABLE IF NOT EXISTS service_job_history (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES service_orders(id) ON DELETE CASCADE,
  previous_status TEXT,
  new_status TEXT NOT NULL,
  changed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  changed_by_name TEXT,
  note TEXT,
  is_public INTEGER NOT NULL DEFAULT 1 CHECK(is_public IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 8. TẠO INDEXES TỐI ƯU TRUY VẤN
CREATE INDEX IF NOT EXISTS idx_services_group ON services(group_id);
CREATE INDEX IF NOT EXISTS idx_services_status ON services(status);
CREATE INDEX IF NOT EXISTS idx_services_featured ON services(featured);
CREATE INDEX IF NOT EXISTS idx_service_packages_service ON service_packages(service_id);
CREATE INDEX IF NOT EXISTS idx_service_addons_service ON service_addons(service_id);
CREATE INDEX IF NOT EXISTS idx_service_fields_service ON service_form_fields(service_id);
CREATE INDEX IF NOT EXISTS idx_service_orders_order ON service_orders(order_id);
CREATE INDEX IF NOT EXISTS idx_service_orders_service ON service_orders(service_id);
CREATE INDEX IF NOT EXISTS idx_service_orders_fulfillment ON service_orders(fulfillment_status);
CREATE INDEX IF NOT EXISTS idx_service_history_job ON service_job_history(job_id);

-- 9. CHUYỂN ĐỔI 4 DANH MỤC SẢN PHẨM SỐ CHÍNH (Idempotent)
-- Deactivate old Roblox categories
UPDATE categories SET status = 'inactive' WHERE slug IN ('roblox-items', 'gamepasses', 'services');

-- Thêm 4 danh mục sản phẩm số mới
INSERT OR IGNORE INTO categories (id, name, slug, description, image_url, sort_order, status)
VALUES
  ('cat_accounts', 'Tài khoản & Acc', 'accounts', 'Tài khoản số, tài khoản dịch vụ và ứng dụng bản quyền đã xác minh.', '/assets/images/categories/cat-accounts.webp', 1, 'active'),
  ('cat_ios', 'iOS & iPadOS', 'ios-ipados', 'Ứng dụng, tiện ích, chứng chỉ và cấu hình chuyên biệt cho iOS và iPadOS.', '/assets/images/categories/cat-ios.webp', 2, 'active'),
  ('cat_android', 'Android APK', 'android-apk', 'Gói cài đặt ứng dụng APK, mod tools và giải pháp tối ưu cho hệ điều hành Android.', '/assets/images/categories/cat-android.webp', 3, 'active'),
  ('cat_pc', 'PC & Windows', 'pc-windows', 'Phần mềm, công cụ hỗ trợ, tài nguyên số và tiện ích tương thích máy tính Windows.', '/assets/images/categories/cat-pc.webp', 4, 'active');

-- Nếu cat_accs cũ có slug 'accounts', cập nhật tên và mô tả cho đúng chuẩn mới
UPDATE categories 
SET name = 'Tài khoản & Acc',
    description = 'Tài khoản số, tài khoản dịch vụ và ứng dụng bản quyền đã xác minh.',
    sort_order = 1,
    status = 'active'
WHERE slug = 'accounts';

-- 10. DEACTIVATE TOÀN BỘ SẢN PHẨM ROBLOX CŨ KHỎI STOREFRONT
-- Bảo toàn foreign keys và lịch sử đơn hàng cũ, không xóa bất kỳ record nào
UPDATE products 
SET status = 'inactive' 
WHERE category_id IN (SELECT id FROM categories WHERE status = 'inactive')
   OR slug IN ('dark-blade-yoru-v2', 'pack-2000-robux-gamepass', 'acc-blox-fruit-max-level-mochi', 'service-cay-cap-blox-fruit-2550', 'trai-permanent-dragon-vinh-vien', 'vip-server-blox-fruit-1-thang', 'trai-kitsune-vinh-vien-out');

