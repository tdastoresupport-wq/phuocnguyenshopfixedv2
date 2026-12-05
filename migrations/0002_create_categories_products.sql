-- ==============================================================================
-- Migration 0002: Create Categories, Products & Product Images
-- Phase 02: Database & Backend Core Engineering
-- ==============================================================================

-- Bảng categories: Danh mục sản phẩm (hỗ trợ phân cấp cha/con)
CREATE TABLE IF NOT EXISTS categories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT UNIQUE NOT NULL,
  description TEXT,
  image_url TEXT,
  parent_id TEXT REFERENCES categories(id) ON DELETE SET NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'inactive')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Bảng products: Sản phẩm số, thông thường hoặc dịch vụ (Giá lưu số nguyên VND)
CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  category_id TEXT REFERENCES categories(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  slug TEXT UNIQUE NOT NULL,
  sku TEXT UNIQUE NOT NULL,
  short_description TEXT,
  description TEXT,
  thumbnail_url TEXT,
  price INTEGER NOT NULL CHECK(price >= 0),
  original_price INTEGER CHECK(original_price IS NULL OR original_price >= price),
  product_type TEXT NOT NULL DEFAULT 'digital' CHECK(product_type IN ('digital', 'physical', 'service')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft', 'active', 'inactive', 'out_of_stock')),
  featured INTEGER NOT NULL DEFAULT 0 CHECK(featured IN (0, 1)),
  stock_quantity INTEGER NOT NULL DEFAULT 0 CHECK(stock_quantity >= 0),
  sold_count INTEGER NOT NULL DEFAULT 0 CHECK(sold_count >= 0),
  views_count INTEGER NOT NULL DEFAULT 0 CHECK(views_count >= 0),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Bảng product_images: Thư viện hình ảnh sản phẩm
CREATE TABLE IF NOT EXISTS product_images (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  image_url TEXT NOT NULL,
  alt_text TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
