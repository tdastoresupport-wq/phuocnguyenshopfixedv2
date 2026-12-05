-- ==============================================================================
-- Migration 0018: V5 Financial, Inventory, Delivery Snapshot & Schema Hardening
-- ZevX Store V5 — Database Truth, Refund Uniqueness, Ledger & Audit Immutability
-- ==============================================================================

-- 1. Bảng product_deliveries chính thức (trước đây khởi tạo runtime trong repository)
CREATE TABLE IF NOT EXISTS product_deliveries (
  product_id TEXT PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  delivery_content TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 2. Snapshot nội dung bàn giao số theo từng dòng đơn hàng (chống rò rỉ tài khoản mới cho người mua cũ)
ALTER TABLE order_items ADD COLUMN delivery_content_snapshot TEXT;

UPDATE order_items
SET delivery_content_snapshot = (
  SELECT pd.delivery_content
  FROM product_deliveries pd
  WHERE pd.product_id = order_items.product_id
)
WHERE delivery_content_snapshot IS NULL
  AND EXISTS (
    SELECT 1
    FROM orders o
    WHERE o.id = order_items.order_id
      AND o.payment_status = 'paid'
  )
  AND EXISTS (
    SELECT 1
    FROM product_deliveries pd
    WHERE pd.product_id = order_items.product_id
      AND pd.delivery_content != ''
  );

-- 3. Ràng buộc duy nhất cho yêu cầu hoàn tiền đang mở hoặc đã xác nhận trên mỗi đơn hàng
UPDATE order_refund_requests AS older
SET status = 'refund_cancelled',
    updated_at = datetime('now')
WHERE older.status IN ('refund_requested', 'refund_processing', 'refund_pending_manual')
  AND EXISTS (
    SELECT 1
    FROM order_refund_requests AS newer
    WHERE newer.order_id = older.order_id
      AND newer.status IN ('refund_requested', 'refund_processing', 'refund_pending_manual', 'refund_confirmed')
      AND (
        julianday(newer.created_at) > julianday(older.created_at)
        OR (julianday(newer.created_at) = julianday(older.created_at) AND newer.id > older.id)
      )
  );

CREATE UNIQUE INDEX IF NOT EXISTS uq_order_refund_active
ON order_refund_requests(order_id)
WHERE status IN ('refund_requested', 'refund_processing', 'refund_pending_manual', 'refund_confirmed');

-- Chống tái sử dụng cùng một mã tham chiếu hoàn tiền ngân hàng bên ngoài cho nhiều đơn
CREATE UNIQUE INDEX IF NOT EXISTS uq_order_refund_external_ref
ON order_refund_requests(external_reference)
WHERE external_reference IS NOT NULL AND external_reference != '' AND status = 'refund_confirmed';

-- 4. Chống cộng tiền hai lần cùng một mã giao dịch cổng thanh toán (provider_transaction_id)
CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_tx_provider_txid_paid
ON payment_transactions(provider, provider_transaction_id)
WHERE provider_transaction_id IS NOT NULL AND provider_transaction_id != '' AND status = 'paid';

CREATE UNIQUE INDEX IF NOT EXISTS uq_wallet_topups_provider_txid_completed
ON wallet_topups(provider, provider_transaction_id)
WHERE provider_transaction_id IS NOT NULL AND provider_transaction_id != '' AND status = 'completed';

-- 5. Đảm bảo tối đa 1 giỏ hàng active cho mỗi tài khoản đã đăng nhập
UPDATE carts AS older
SET status = 'abandoned',
    updated_at = datetime('now')
WHERE older.user_id IS NOT NULL
  AND older.status = 'active'
  AND EXISTS (
    SELECT 1
    FROM carts AS newer
    WHERE newer.user_id = older.user_id
      AND newer.status = 'active'
      AND (
        julianday(newer.created_at) > julianday(older.created_at)
        OR (julianday(newer.created_at) = julianday(older.created_at) AND newer.id > older.id)
      )
  );

CREATE UNIQUE INDEX IF NOT EXISTS uq_carts_one_active_per_user
ON carts(user_id)
WHERE user_id IS NOT NULL AND status = 'active';

-- 6. Chống trùng lặp đánh giá của cùng một người dùng trên cùng một sản phẩm
DELETE FROM reviews
WHERE id IN (
  SELECT older.id
  FROM reviews AS older
  WHERE EXISTS (
    SELECT 1
    FROM reviews AS newer
    WHERE newer.user_id = older.user_id
      AND newer.product_id = older.product_id
      AND (
        julianday(newer.created_at) > julianday(older.created_at)
        OR (julianday(newer.created_at) = julianday(older.created_at) AND newer.id > older.id)
      )
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_reviews_user_product
ON reviews(user_id, product_id);

-- 7. Bổ sung chỉ mục tra cứu đối soát, phân công dịch vụ và dọn dẹp rate limit
CREATE INDEX IF NOT EXISTS idx_orders_payment_reference
ON orders(payment_reference)
WHERE payment_reference IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_service_orders_assigned_user
ON service_orders(assigned_to_user_id)
WHERE assigned_to_user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payment_events_order_id
ON payment_events(order_id)
WHERE order_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_rate_limits_expires_at
ON rate_limits(expires_at);

-- 8. Bảo vệ tính bất biến (Append-Only Immutability) cho Sổ cái Ví & Nhật ký Kiểm toán Admin
CREATE TRIGGER IF NOT EXISTS trg_wallet_ledger_immutable_update
BEFORE UPDATE ON wallet_ledger_entries
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_LEDGER_VIOLATION: wallet_ledger_entries cannot be updated');
END;

CREATE TRIGGER IF NOT EXISTS trg_wallet_ledger_immutable_delete
BEFORE DELETE ON wallet_ledger_entries
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_LEDGER_VIOLATION: wallet_ledger_entries cannot be deleted');
END;

CREATE TRIGGER IF NOT EXISTS trg_admin_audit_immutable_update
BEFORE UPDATE ON admin_audit_logs
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_AUDIT_VIOLATION: admin_audit_logs cannot be updated');
END;

CREATE TRIGGER IF NOT EXISTS trg_admin_audit_immutable_delete
BEFORE DELETE ON admin_audit_logs
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_AUDIT_VIOLATION: admin_audit_logs cannot be deleted');
END;
