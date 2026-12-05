-- ==============================================================================
-- Migration 0025: Durable Payment Fulfillment Queue & Crash-Recovery Jobs
-- Phase 01: Durable Payment Fulfillment Engine
--
-- Mục tiêu:
-- - Tách trạng thái thanh toán (payment_status = 'paid') khỏi trạng thái bàn giao (fulfillment).
-- - Đảm bảo mọi đơn hàng đã thanh toán thành công đều có job bàn giao bền vững trong D1.
-- - Hỗ trợ claim theo compare-and-set (lease_owner, lease_expires_at), retry exponential backoff,
--   chống trùng job bằng UNIQUE(order_id, job_type), và cô lập job chết ('dead') sau max_attempts.
-- ==============================================================================

CREATE TABLE IF NOT EXISTS order_fulfillment_jobs (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  job_type TEXT NOT NULL CHECK(
    job_type IN ('standard_delivery', 'blindbox_reward', 'ff_blindbox_delivery', 'order_fulfillment')
  ),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(
    status IN ('pending', 'processing', 'retry', 'completed', 'dead')
  ),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK(max_attempts >= 1),
  available_at TEXT NOT NULL DEFAULT (datetime('now')),
  lease_owner TEXT,
  lease_expires_at TEXT,
  last_attempt_at TEXT,
  last_error TEXT,
  result_summary_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT,
  CONSTRAINT uq_order_fulfillment_jobs_order_type UNIQUE (order_id, job_type)
);

-- Chỉ mục tối ưu truy vấn job đến hạn ('pending', 'retry') theo thứ tự thời gian
CREATE INDEX IF NOT EXISTS idx_order_fulfillment_jobs_due
ON order_fulfillment_jobs(status, available_at, created_at);

-- Chỉ mục phát hiện và thu hồi lease bị treo khi worker crash ('processing')
CREATE INDEX IF NOT EXISTS idx_order_fulfillment_jobs_lease
ON order_fulfillment_jobs(status, lease_expires_at);

-- Chỉ mục tra cứu job theo đơn hàng và trạng thái
CREATE INDEX IF NOT EXISTS idx_order_fulfillment_jobs_order_status
ON order_fulfillment_jobs(order_id, status);

-- Chỉ mục hỗ trợ phân trang danh sách giám sát cho Admin
CREATE INDEX IF NOT EXISTS idx_order_fulfillment_jobs_created
ON order_fulfillment_jobs(created_at DESC, id DESC);
