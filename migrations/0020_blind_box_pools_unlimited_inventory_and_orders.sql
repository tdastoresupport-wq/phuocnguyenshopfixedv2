-- ==============================================================================
-- Migration 0020: Independent Blind Box Reward Pools, Unlimited Inventory & Strict Commerce Hardening
-- ZevX Store — Enterprise Digital Commerce, Weighted Server Random & Anti-Exploit Inventory
-- ==============================================================================

-- 1. Upgrade products table with is_unlimited & reward_pool_id (Non-destructive, preserves all foreign keys)
ALTER TABLE products ADD COLUMN is_unlimited INTEGER NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN reward_pool_id TEXT;

CREATE INDEX IF NOT EXISTS idx_products_slug ON products(slug);
CREATE INDEX IF NOT EXISTS idx_products_category_id ON products(category_id);
CREATE INDEX IF NOT EXISTS idx_products_status ON products(status);
CREATE INDEX IF NOT EXISTS idx_products_featured ON products(featured);
CREATE INDEX IF NOT EXISTS idx_products_price ON products(price);
CREATE INDEX IF NOT EXISTS idx_products_created_at ON products(created_at);
CREATE INDEX IF NOT EXISTS idx_products_sold_count ON products(sold_count);
CREATE INDEX IF NOT EXISTS idx_products_type ON products(product_type);
CREATE INDEX IF NOT EXISTS idx_products_unlimited ON products(is_unlimited);
CREATE INDEX IF NOT EXISTS idx_products_pool ON products(reward_pool_id);

-- 2. Reward Pools: Nhóm phần thưởng độc lập cho túi mù
CREATE TABLE IF NOT EXISTS reward_pools (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'inactive')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_reward_pools_status ON reward_pools(status);

-- 3. Reward Pool Items: Các phần thưởng trong nhóm với trọng số và kho giới hạn/vô hạn
CREATE TABLE IF NOT EXISTS reward_pool_items (
  id TEXT PRIMARY KEY,
  pool_id TEXT NOT NULL REFERENCES reward_pools(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  reward_type TEXT NOT NULL DEFAULT 'text' CHECK(reward_type IN ('text', 'product', 'url')),
  content TEXT,
  ref_product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
  weight INTEGER NOT NULL DEFAULT 1 CHECK(weight >= 1),
  is_unlimited INTEGER NOT NULL DEFAULT 0 CHECK(is_unlimited IN (0, 1)),
  stock_quantity INTEGER NOT NULL DEFAULT 0 CHECK(stock_quantity >= 0),
  distributed_count INTEGER NOT NULL DEFAULT 0 CHECK(distributed_count >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'inactive')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_reward_pool_items_pool_status ON reward_pool_items(pool_id, status);

-- 4. Bảng liên kết sản phẩm và nhóm phần thưởng (Hỗ trợ 1 sản phẩm gắn nhiều nhóm phần thưởng)
CREATE TABLE IF NOT EXISTS product_reward_pools (
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  pool_id TEXT NOT NULL REFERENCES reward_pools(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (product_id, pool_id)
);

CREATE INDEX IF NOT EXISTS idx_product_reward_pools_pool ON product_reward_pools(pool_id);

-- 5. Bảng ghi nhận kết quả mở túi mù bất biến (Immutable Unbox Ledger)
CREATE TABLE IF NOT EXISTS order_blindbox_rewards (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  order_item_id TEXT NOT NULL REFERENCES order_items(id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  pool_id TEXT NOT NULL REFERENCES reward_pools(id) ON DELETE RESTRICT,
  reward_item_id TEXT NOT NULL REFERENCES reward_pool_items(id) ON DELETE RESTRICT,
  reward_title_snapshot TEXT NOT NULL,
  reward_type_snapshot TEXT NOT NULL,
  reward_content_snapshot TEXT,
  weight_snapshot INTEGER NOT NULL,
  awarded_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_order_blindbox_rewards_item ON order_blindbox_rewards(order_item_id);
CREATE INDEX IF NOT EXISTS idx_order_blindbox_rewards_order ON order_blindbox_rewards(order_id);
CREATE INDEX IF NOT EXISTS idx_order_blindbox_rewards_user ON order_blindbox_rewards(user_id);
CREATE INDEX IF NOT EXISTS idx_order_blindbox_rewards_item_id ON order_blindbox_rewards(reward_item_id);

-- Bảo vệ tính bất biến của kết quả mở túi mù: cấm sửa hoặc xóa bản ghi đã ghi nhận
CREATE TRIGGER IF NOT EXISTS trg_order_blindbox_rewards_no_update
BEFORE UPDATE ON order_blindbox_rewards
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_BLINDBOX_REWARD: order_blindbox_rewards entries cannot be updated');
END;

CREATE TRIGGER IF NOT EXISTS trg_order_blindbox_rewards_no_delete
BEFORE DELETE ON order_blindbox_rewards
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_BLINDBOX_REWARD: order_blindbox_rewards entries cannot be deleted');
END;
