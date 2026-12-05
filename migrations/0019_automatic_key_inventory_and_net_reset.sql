-- ==============================================================================
-- Migration 0019: Automatic Key Pool Inventory, Blind Box Pool & Financial Net Revenue Reset
-- ZevX Store — Production-Grade License Key Vault, Random Blind Box & Immutable Net Reporting Milestone
-- ==============================================================================

-- 1. Bổ sung trường delivery_mode cho bảng products (mặc định 'static' cho toàn bộ sản phẩm hiện tại)
ALTER TABLE products ADD COLUMN delivery_mode TEXT NOT NULL DEFAULT 'static' CHECK(delivery_mode IN ('static', 'key_pool', 'blindbox_pool'));

-- 2. Bổ sung trường paid_at cho bảng orders và backfill lịch sử thanh toán chính xác
ALTER TABLE orders ADD COLUMN paid_at TEXT;

-- Backfill lịch sử: Ưu tiên paid_at từ giao dịch cổng thanh toán (payment_transactions)
UPDATE orders
SET paid_at = (
  SELECT pt.paid_at
  FROM payment_transactions pt
  WHERE pt.order_id = orders.id
    AND pt.status = 'paid'
    AND pt.paid_at IS NOT NULL
  ORDER BY pt.paid_at DESC
  LIMIT 1
)
WHERE orders.payment_status = 'paid' AND orders.paid_at IS NULL;

-- Fallback an toàn cho các đơn hàng đã paid nhưng không có payment_transactions tương ứng
UPDATE orders
SET paid_at = COALESCE(orders.updated_at, orders.created_at)
WHERE orders.payment_status = 'paid' AND orders.paid_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_orders_paid_at
ON orders(paid_at)
WHERE paid_at IS NOT NULL;

-- 3. Bảng dashboard_net_resets: Lưu trữ lịch sử mốc đặt lại chỉ số Doanh thu thực nhận (Net KPI)
CREATE TABLE IF NOT EXISTS dashboard_net_resets (
  id TEXT PRIMARY KEY,
  reset_at TEXT NOT NULL,
  net_before_reset INTEGER NOT NULL CHECK(net_before_reset >= 0),
  performed_by TEXT NOT NULL REFERENCES users(id),
  reason TEXT,
  idempotency_key TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_dashboard_net_resets_reset_at
ON dashboard_net_resets(reset_at DESC);

-- Bảo vệ tính bất biến (Append-Only Immutability) cho lịch sử Net Reset
CREATE TRIGGER IF NOT EXISTS trg_dashboard_net_resets_immutable_update
BEFORE UPDATE ON dashboard_net_resets
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_NET_RESET_VIOLATION: dashboard_net_resets cannot be updated');
END;

CREATE TRIGGER IF NOT EXISTS trg_dashboard_net_resets_immutable_delete
BEFORE DELETE ON dashboard_net_resets
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_NET_RESET_VIOLATION: dashboard_net_resets cannot be deleted');
END;

-- 4. Bảng product_key_inventory: Kho quản lý từng license key số lượng lớn độc lập
CREATE TABLE IF NOT EXISTS product_key_inventory (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  key_ciphertext TEXT NOT NULL,
  key_iv TEXT NOT NULL,
  key_fingerprint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'available' CHECK(status IN ('available', 'reserved', 'delivered', 'void')),
  order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
  order_item_id TEXT REFERENCES order_items(id) ON DELETE SET NULL,
  import_batch_id TEXT,
  imported_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  reserved_at TEXT,
  delivered_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Ràng buộc chống nhập trùng cùng một key cho một sản phẩm qua HMAC fingerprint
CREATE UNIQUE INDEX IF NOT EXISTS uq_product_key_inventory_product_fingerprint
ON product_key_inventory(product_id, key_fingerprint);

-- Chỉ mục tối ưu tìm key khả dụng theo sản phẩm
CREATE INDEX IF NOT EXISTS idx_product_key_inventory_product_status
ON product_key_inventory(product_id, status);

-- Chỉ mục tra cứu key theo order_id và order_item_id
CREATE INDEX IF NOT EXISTS idx_product_key_inventory_order_item
ON product_key_inventory(order_id, order_item_id);

-- Bảo vệ tuyệt đối không bao giờ cho xóa license key đã giao cho khách hàng
CREATE TRIGGER IF NOT EXISTS trg_product_key_inventory_prevent_delete_delivered
BEFORE DELETE ON product_key_inventory
FOR EACH ROW
WHEN OLD.status = 'delivered'
BEGIN
  SELECT RAISE(ABORT, 'KEY_DELIVERY_PROTECTION: Delivered license keys cannot be deleted.');
END;

-- 5. Bảng product_key_import_batches: Nhật ký lịch sử các đợt nhập key hàng loạt
CREATE TABLE IF NOT EXISTS product_key_import_batches (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  imported_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'completed' CHECK(status IN ('pending', 'completed', 'failed')),
  failure_reason TEXT,
  total_lines INTEGER NOT NULL CHECK(total_lines >= 0),
  valid_count INTEGER NOT NULL CHECK(valid_count >= 0),
  added_count INTEGER NOT NULL CHECK(added_count >= 0),
  duplicate_count INTEGER NOT NULL CHECK(duplicate_count >= 0),
  invalid_count INTEGER NOT NULL CHECK(invalid_count >= 0),
  idempotency_key TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_product_key_import_batches_product
ON product_key_import_batches(product_id, created_at DESC);

-- 6. Bảng product_blindbox_items: Kho phần thưởng link tải ngẫu nhiên (Túi mù)
CREATE TABLE IF NOT EXISTS product_blindbox_items (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  url_ciphertext TEXT NOT NULL,
  url_iv TEXT NOT NULL,
  url_fingerprint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'available' CHECK(status IN ('available', 'reserved', 'delivered', 'void')),
  order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
  order_item_id TEXT REFERENCES order_items(id) ON DELETE SET NULL,
  import_batch_id TEXT,
  imported_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  reserved_at TEXT,
  delivered_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_product_blindbox_product_fingerprint
ON product_blindbox_items(product_id, url_fingerprint);

CREATE INDEX IF NOT EXISTS idx_product_blindbox_product_status
ON product_blindbox_items(product_id, status);

CREATE INDEX IF NOT EXISTS idx_product_blindbox_order_item
ON product_blindbox_items(order_id, order_item_id);

-- Bảo vệ tuyệt đối không bao giờ cho xóa phần thưởng túi mù đã giao cho khách hàng
CREATE TRIGGER IF NOT EXISTS trg_product_blindbox_prevent_delete_delivered
BEFORE DELETE ON product_blindbox_items
FOR EACH ROW
WHEN OLD.status = 'delivered'
BEGIN
  SELECT RAISE(ABORT, 'BLINDBOX_DELIVERY_PROTECTION: Delivered blindbox items cannot be deleted.');
END;

-- 7. Bảng product_blindbox_import_batches: Nhật ký lịch sử các đợt nhập link túi mù
CREATE TABLE IF NOT EXISTS product_blindbox_import_batches (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  imported_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'completed' CHECK(status IN ('pending', 'completed', 'failed')),
  failure_reason TEXT,
  total_lines INTEGER NOT NULL CHECK(total_lines >= 0),
  valid_count INTEGER NOT NULL CHECK(valid_count >= 0),
  added_count INTEGER NOT NULL CHECK(added_count >= 0),
  duplicate_count INTEGER NOT NULL CHECK(duplicate_count >= 0),
  invalid_count INTEGER NOT NULL CHECK(invalid_count >= 0),
  allow_duplicates INTEGER NOT NULL DEFAULT 0 CHECK(allow_duplicates IN (0, 1)),
  idempotency_key TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_product_blindbox_import_batches_product
ON product_blindbox_import_batches(product_id, created_at DESC);
