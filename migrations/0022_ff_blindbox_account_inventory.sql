-- ==============================================================================
-- Migration 0022: ZevX FF Mystery Vault — Free Fire Blind Box Account Inventory & Cryptographic Ledger
-- Architecture: Independent Account Pool, Encrypted Payload Vault, Inventory Holds & Immutable Delivery Ledger
-- ==============================================================================

-- 1. Bảng ff_blindbox_pools: Quản lý nhóm kho tài khoản Free Fire độc lập & Compliance Gate
CREATE TABLE IF NOT EXISTS ff_blindbox_pools (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft', 'active', 'paused')),
  compliance_status TEXT NOT NULL DEFAULT 'unverified' CHECK(compliance_status IN ('unverified', 'approved', 'rejected')),
  authorization_reference TEXT,
  approved_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  approved_at TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_ff_blindbox_pools_status ON ff_blindbox_pools(status);
CREATE INDEX IF NOT EXISTS idx_ff_blindbox_pools_compliance ON ff_blindbox_pools(compliance_status);

-- 2. Bảng ff_blindbox_products: Liên kết sản phẩm ZevX với FF Account Pool (Feature Gate mặc định OFF)
CREATE TABLE IF NOT EXISTS ff_blindbox_products (
  product_id TEXT PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  pool_id TEXT NOT NULL REFERENCES ff_blindbox_pools(id) ON DELETE RESTRICT,
  game_code TEXT NOT NULL DEFAULT 'free_fire',
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0, 1)),
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_ff_blindbox_products_pool ON ff_blindbox_products(pool_id);
CREATE INDEX IF NOT EXISTS idx_ff_blindbox_products_enabled ON ff_blindbox_products(enabled);

-- 3. Bảng ff_blindbox_account_import_batches: Theo dõi từng đợt nhập tài khoản hàng loạt
CREATE TABLE IF NOT EXISTS ff_blindbox_account_import_batches (
  id TEXT PRIMARY KEY,
  pool_id TEXT NOT NULL REFERENCES ff_blindbox_pools(id) ON DELETE RESTRICT,
  imported_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'completed', 'failed')),
  failure_reason TEXT,
  total_lines INTEGER NOT NULL DEFAULT 0,
  valid_count INTEGER NOT NULL DEFAULT 0,
  added_count INTEGER NOT NULL DEFAULT 0,
  duplicate_count INTEGER NOT NULL DEFAULT 0,
  invalid_count INTEGER NOT NULL DEFAULT 0,
  idempotency_key TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_ff_import_batches_pool ON ff_blindbox_account_import_batches(pool_id);

-- 4. Bảng ff_blindbox_accounts: Kho lưu từng tài khoản mã hóa AES-256-GCM riêng biệt
CREATE TABLE IF NOT EXISTS ff_blindbox_accounts (
  id TEXT PRIMARY KEY,
  pool_id TEXT NOT NULL REFERENCES ff_blindbox_pools(id) ON DELETE RESTRICT,
  payload_ciphertext TEXT NOT NULL,
  payload_iv TEXT NOT NULL,
  payload_fingerprint TEXT NOT NULL,
  payload_version INTEGER NOT NULL DEFAULT 1,
  rarity_tier TEXT NOT NULL,
  weight INTEGER NOT NULL CHECK(weight >= 1),
  public_metadata_json TEXT,
  status TEXT NOT NULL DEFAULT 'available' CHECK(status IN ('available', 'delivered', 'quarantined', 'void')),
  import_batch_id TEXT REFERENCES ff_blindbox_account_import_batches(id) ON DELETE SET NULL,
  imported_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  order_id TEXT REFERENCES orders(id) ON DELETE RESTRICT,
  order_item_id TEXT REFERENCES order_items(id) ON DELETE RESTRICT,
  unit_index INTEGER,
  delivered_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Chỉ mục chống nhập trùng lặp tài khoản cùng pool bằng HMAC fingerprint
CREATE UNIQUE INDEX IF NOT EXISTS uq_ff_blindbox_accounts_pool_fingerprint
ON ff_blindbox_accounts(pool_id, payload_fingerprint);

-- Chỉ mục bảo vệ đơn vị tài khoản đã gán vào order_item/unit_index
CREATE UNIQUE INDEX IF NOT EXISTS uq_ff_blindbox_accounts_item_unit
ON ff_blindbox_accounts(order_item_id, unit_index)
WHERE order_item_id IS NOT NULL AND unit_index IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ff_accounts_pool_status ON ff_blindbox_accounts(pool_id, status);
CREATE INDEX IF NOT EXISTS idx_ff_accounts_order ON ff_blindbox_accounts(order_id);
CREATE INDEX IF NOT EXISTS idx_ff_accounts_order_item ON ff_blindbox_accounts(order_item_id);
CREATE INDEX IF NOT EXISTS idx_ff_accounts_batch ON ff_blindbox_accounts(import_batch_id);
CREATE INDEX IF NOT EXISTS idx_ff_accounts_rarity_status ON ff_blindbox_accounts(rarity_tier, status);

-- 5. Bảng ff_blindbox_account_holds: Giữ số lượng tồn kho khả dụng cho đơn chưa thanh toán
CREATE TABLE IF NOT EXISTS ff_blindbox_account_holds (
  id TEXT PRIMARY KEY,
  pool_id TEXT NOT NULL REFERENCES ff_blindbox_pools(id) ON DELETE RESTRICT,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  order_item_id TEXT NOT NULL REFERENCES order_items(id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  quantity INTEGER NOT NULL CHECK(quantity > 0),
  remaining_quantity INTEGER NOT NULL CHECK(remaining_quantity >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'consumed', 'released', 'expired')),
  expires_at TEXT NOT NULL,
  released_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_ff_blindbox_holds_order_item
ON ff_blindbox_account_holds(order_item_id);

CREATE INDEX IF NOT EXISTS idx_ff_holds_expires_status ON ff_blindbox_account_holds(expires_at, status);
CREATE INDEX IF NOT EXISTS idx_ff_holds_pool_status ON ff_blindbox_account_holds(pool_id, status);
CREATE INDEX IF NOT EXISTS idx_ff_holds_order ON ff_blindbox_account_holds(order_id);

-- 6. Bảng ff_blindbox_account_deliveries: Ledger ghi nhận bất biến mỗi tài khoản được bàn giao
CREATE TABLE IF NOT EXISTS ff_blindbox_account_deliveries (
  id TEXT PRIMARY KEY,
  inventory_id TEXT NOT NULL REFERENCES ff_blindbox_accounts(id) ON DELETE RESTRICT,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  order_item_id TEXT NOT NULL REFERENCES order_items(id) ON DELETE RESTRICT,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  pool_id TEXT NOT NULL REFERENCES ff_blindbox_pools(id) ON DELETE RESTRICT,
  unit_index INTEGER NOT NULL,
  rarity_snapshot TEXT NOT NULL,
  weight_snapshot INTEGER NOT NULL,
  public_metadata_snapshot TEXT,
  delivered_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_ff_blindbox_account_deliveries_inventory
ON ff_blindbox_account_deliveries(inventory_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_ff_blindbox_account_deliveries_item_unit
ON ff_blindbox_account_deliveries(order_item_id, unit_index);

CREATE INDEX IF NOT EXISTS idx_ff_deliveries_order ON ff_blindbox_account_deliveries(order_id);
CREATE INDEX IF NOT EXISTS idx_ff_deliveries_user ON ff_blindbox_account_deliveries(user_id);
CREATE INDEX IF NOT EXISTS idx_ff_deliveries_pool_rarity ON ff_blindbox_account_deliveries(pool_id, rarity_snapshot);

-- 7. Triggers bảo vệ toàn vẹn và bất biến (Immutability Enforcers)

-- Chống xóa tài khoản đã bàn giao
CREATE TRIGGER IF NOT EXISTS trg_ff_blindbox_accounts_prevent_delete_delivered
BEFORE DELETE ON ff_blindbox_accounts
FOR EACH ROW
WHEN OLD.status = 'delivered'
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_DELIVERY_ACCOUNT: Cannot delete an account that has been delivered');
END;

-- Chống đưa tài khoản đã bàn giao trở lại trạng thái khác
CREATE TRIGGER IF NOT EXISTS trg_ff_blindbox_accounts_prevent_delivered_to_available
BEFORE UPDATE OF status ON ff_blindbox_accounts
FOR EACH ROW
WHEN OLD.status = 'delivered' AND NEW.status != 'delivered'
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_DELIVERY_ACCOUNT: A delivered account cannot be reverted to any other status');
END;

-- Bất biến sổ cái bàn giao: Chống UPDATE
CREATE TRIGGER IF NOT EXISTS trg_ff_blindbox_account_deliveries_immutable_update
BEFORE UPDATE ON ff_blindbox_account_deliveries
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_DELIVERY_LEDGER: ff_blindbox_account_deliveries records cannot be updated');
END;

-- Bất biến sổ cái bàn giao: Chống DELETE
CREATE TRIGGER IF NOT EXISTS trg_ff_blindbox_account_deliveries_immutable_delete
BEFORE DELETE ON ff_blindbox_account_deliveries
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_DELIVERY_LEDGER: ff_blindbox_account_deliveries records cannot be deleted');
END;

-- Bảo vệ số lượng hold: remaining_quantity không được lớn hơn quantity ban đầu
CREATE TRIGGER IF NOT EXISTS trg_ff_blindbox_account_holds_quantity_check
BEFORE UPDATE ON ff_blindbox_account_holds
FOR EACH ROW
WHEN NEW.remaining_quantity > NEW.quantity
BEGIN
  SELECT RAISE(ABORT, 'INVALID_HOLD_QUANTITY: remaining_quantity cannot exceed total quantity');
END;
