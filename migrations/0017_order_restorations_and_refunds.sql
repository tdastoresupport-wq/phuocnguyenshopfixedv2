-- ==============================================================================
-- Migration 0017: Durable Order Inventory Restoration Guard & Refund Workflow
-- Phase Admin Forensic V3: Data Integrity & Concurrency Safety
-- ==============================================================================

-- 1. Bảng bảo vệ hoàn trả kho đơn hàng (Durable Inventory Restoration Guard)
-- Đảm bảo mỗi đơn hàng chỉ được hoàn kho đúng một lần duy nhất qua ràng buộc UNIQUE(order_id)
CREATE TABLE IF NOT EXISTS order_inventory_restorations (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL UNIQUE,
  restored_at TEXT NOT NULL DEFAULT (datetime('now')),
  restored_by TEXT,
  items_count INTEGER NOT NULL DEFAULT 0,
  restoration_details TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_order_restorations_order_id ON order_inventory_restorations(order_id);

-- 2. Bảng theo dõi quy trình hoàn tiền minh bạch (Explicit Refund Workflow)
-- Theo dõi các trạng thái: refund_requested -> refund_pending_manual -> refund_confirmed / refund_failed
CREATE TABLE IF NOT EXISTS order_refund_requests (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  refund_type TEXT NOT NULL CHECK(refund_type IN ('wallet', 'external_manual', 'external_gateway')),
  amount INTEGER NOT NULL CHECK(amount > 0),
  status TEXT NOT NULL CHECK(status IN ('refund_requested', 'refund_processing', 'refund_pending_manual', 'refund_confirmed', 'refund_failed')),
  reason TEXT NOT NULL,
  external_reference TEXT,
  evidence TEXT,
  failure_reason TEXT,
  requested_by TEXT NOT NULL,
  processed_by TEXT,
  confirmed_by TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_order_refunds_order_id ON order_refund_requests(order_id);
CREATE INDEX IF NOT EXISTS idx_order_refunds_status ON order_refund_requests(status);
