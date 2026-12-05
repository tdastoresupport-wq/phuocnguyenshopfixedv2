-- ==============================================================================
-- Migration 0021: Seller System, Role-Based Access, Wholesale Catalog & Inventory
-- ZevX Store — Private Wholesale Portal, Volume Pricing & Bulk Inventory
-- ==============================================================================

-- 1. Bổ sung phạm vi hiển thị cho danh mục: 'public' (mặc định) hoặc 'seller_only'
ALTER TABLE categories ADD COLUMN access_scope TEXT NOT NULL DEFAULT 'public' CHECK(access_scope IN ('public', 'seller_only'));
CREATE INDEX IF NOT EXISTS idx_categories_access_scope ON categories(access_scope);

-- 2. Bổ sung cấu hình bán sỉ cho sản phẩm
ALTER TABLE products ADD COLUMN channel TEXT NOT NULL DEFAULT 'retail' CHECK(channel IN ('retail', 'wholesale', 'both'));
ALTER TABLE products ADD COLUMN min_order_qty INTEGER NOT NULL DEFAULT 1 CHECK(min_order_qty >= 1);
ALTER TABLE products ADD COLUMN max_order_qty INTEGER CHECK(max_order_qty IS NULL OR max_order_qty >= min_order_qty);
ALTER TABLE products ADD COLUMN qty_step INTEGER NOT NULL DEFAULT 1 CHECK(qty_step >= 1);
ALTER TABLE products ADD COLUMN wholesale_price INTEGER CHECK(wholesale_price IS NULL OR wholesale_price >= 0);
CREATE INDEX IF NOT EXISTS idx_products_channel ON products(channel);

-- 3. Bảng bậc giá sỉ theo số lượng (Wholesale Volume Pricing Tiers)
CREATE TABLE IF NOT EXISTS product_price_tiers (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  min_quantity INTEGER NOT NULL CHECK(min_quantity >= 1),
  max_quantity INTEGER CHECK(max_quantity IS NULL OR max_quantity >= min_quantity),
  unit_price INTEGER NOT NULL CHECK(unit_price >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'inactive')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_product_price_tiers_product ON product_price_tiers(product_id, status);

-- 4. Bảng hồ sơ Seller (Quản lý ngày cấp, người cấp, trạng thái và ghi chú)
CREATE TABLE IF NOT EXISTS seller_profiles (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  granted_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  granted_at TEXT NOT NULL DEFAULT (datetime('now')),
  revoked_at TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'suspended')),
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_seller_profiles_status ON seller_profiles(status);

-- 5. Bảng giỏ hàng bán sỉ riêng biệt (Hoàn toàn cách ly khỏi giỏ hàng bán lẻ)
CREATE TABLE IF NOT EXISTS seller_carts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'converted', 'abandoned')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_seller_carts_active_per_user ON seller_carts(user_id) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS seller_cart_items (
  id TEXT PRIMARY KEY,
  cart_id TEXT NOT NULL REFERENCES seller_carts(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  quantity INTEGER NOT NULL CHECK(quantity >= 1),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(cart_id, product_id)
);
CREATE INDEX IF NOT EXISTS idx_seller_cart_items_cart ON seller_cart_items(cart_id);

-- 6. Nâng cấp đơn hàng với kênh phân phối ('retail' | 'wholesale') và snapshot bậc giá
ALTER TABLE orders ADD COLUMN order_channel TEXT NOT NULL DEFAULT 'retail' CHECK(order_channel IN ('retail', 'wholesale'));
CREATE INDEX IF NOT EXISTS idx_orders_order_channel ON orders(order_channel);

ALTER TABLE order_items ADD COLUMN price_tier_snapshot TEXT;
