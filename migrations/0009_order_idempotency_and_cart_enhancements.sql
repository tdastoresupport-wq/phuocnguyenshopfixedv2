-- ==============================================================================
-- Migration 0009: Idempotency Protection, Access Tokens & Cart Enhancements
-- Phase 05: Cart, Checkout & Order Management Engineering
-- ==============================================================================

-- 1. Bổ sung các cột an toàn vào bảng orders
ALTER TABLE orders ADD COLUMN idempotency_key TEXT;
ALTER TABLE orders ADD COLUMN access_token_hash TEXT;
ALTER TABLE orders ADD COLUMN payment_reference TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_idempotency_key 
ON orders(idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_orders_access_token_hash 
ON orders(access_token_hash) WHERE access_token_hash IS NOT NULL;

-- 2. Bổ sung thời gian hết hạn cho bảng carts
ALTER TABLE carts ADD COLUMN expires_at TEXT;

-- 3. Bảng idempotency_records: Chống submit trùng lặp (double submit), lưu trạng thái xử lý
CREATE TABLE IF NOT EXISTS idempotency_records (
  key TEXT PRIMARY KEY,
  scope TEXT NOT NULL DEFAULT 'checkout',
  session_or_user TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'processing' CHECK(status IN ('processing', 'completed', 'failed')),
  order_id TEXT,
  response_body TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_idempotency_expires ON idempotency_records(expires_at);
