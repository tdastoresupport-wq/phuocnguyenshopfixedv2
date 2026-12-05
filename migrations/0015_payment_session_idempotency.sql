-- Giữ tối đa một phiên thanh toán đang chờ cho mỗi đơn hàng.
-- Các phiên pending cũ được giữ lại bản mới nhất; phiên cũ hơn được đóng để tránh QR trùng.
UPDATE payment_transactions AS older
SET status = 'failed',
    failed_reason = 'Closed during payment-session idempotency migration',
    updated_at = datetime('now')
WHERE older.status = 'pending'
  AND EXISTS (
    SELECT 1
    FROM payment_transactions AS newer
    WHERE newer.order_id = older.order_id
      AND newer.status = 'pending'
      AND (
        julianday(newer.created_at) > julianday(older.created_at)
        OR (julianday(newer.created_at) = julianday(older.created_at) AND newer.id > older.id)
      )
  );

CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_transactions_one_pending_per_order
ON payment_transactions(order_id)
WHERE status = 'pending';

-- Một tài khoản chỉ được có tối đa một phiên nạp ví đang chờ.
-- Giữ phiên mới nhất nếu dữ liệu lịch sử đã có nhiều QR pending.
UPDATE wallet_topups AS older
SET status = 'expired'
WHERE older.status = 'pending'
  AND EXISTS (
    SELECT 1
    FROM wallet_topups AS newer
    WHERE newer.user_id = older.user_id
      AND newer.status = 'pending'
      AND (
        julianday(newer.created_at) > julianday(older.created_at)
        OR (julianday(newer.created_at) = julianday(older.created_at) AND newer.id > older.id)
      )
  );

CREATE UNIQUE INDEX IF NOT EXISTS uq_wallet_topups_one_pending_per_user
ON wallet_topups(user_id)
WHERE status = 'pending';
