-- ==============================================================================
-- Migration 0012: Payment Automation, Webhook Events & Reconciliation
-- Phase 08: Payment Automation & Advanced Experience Engineering
-- ==============================================================================

-- 1. Bảng payment_transactions: Quản lý từng phiên/giao dịch thanh toán
CREATE TABLE IF NOT EXISTS payment_transactions (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK(provider IN ('sepay', 'payos', 'momo', 'manual')),
  provider_transaction_id TEXT,
  provider_order_code TEXT,
  payment_reference TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK(amount >= 0),
  currency TEXT NOT NULL DEFAULT 'VND',
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'paid', 'failed', 'refunded')),
  payment_url TEXT,
  qr_code_url TEXT,
  raw_metadata TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  paid_at TEXT,
  failed_reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_payment_transactions_order_id 
ON payment_transactions(order_id);

CREATE INDEX IF NOT EXISTS idx_payment_transactions_provider_ref 
ON payment_transactions(provider, payment_reference);

CREATE INDEX IF NOT EXISTS idx_payment_transactions_status 
ON payment_transactions(status);

CREATE INDEX IF NOT EXISTS idx_payment_transactions_created 
ON payment_transactions(created_at DESC);

-- 2. Bảng payment_events: Chống webhook trùng lặp, lưu dấu vết sự kiện từ Provider
CREATE TABLE IF NOT EXISTS payment_events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  processing_status TEXT NOT NULL DEFAULT 'processing' CHECK(processing_status IN ('processing', 'completed', 'failed', 'ignored')),
  transaction_id TEXT REFERENCES payment_transactions(id) ON DELETE SET NULL,
  order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
  error_message TEXT,
  received_at TEXT NOT NULL DEFAULT (datetime('now')),
  processed_at TEXT,
  CONSTRAINT uq_payment_event UNIQUE (provider, provider_event_id)
);

CREATE INDEX IF NOT EXISTS idx_payment_events_provider_event 
ON payment_events(provider, provider_event_id);

CREATE INDEX IF NOT EXISTS idx_payment_events_hash 
ON payment_events(payload_hash);

CREATE INDEX IF NOT EXISTS idx_payment_events_received 
ON payment_events(received_at DESC);

-- 3. Bảng payment_reconciliation_logs: Ghi nhận sự bất thường đối soát (thiếu tiền, thừa tiền, đơn hủy...)
CREATE TABLE IF NOT EXISTS payment_reconciliation_logs (
  id TEXT PRIMARY KEY,
  order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
  payment_transaction_id TEXT REFERENCES payment_transactions(id) ON DELETE SET NULL,
  provider TEXT NOT NULL,
  issue_type TEXT NOT NULL CHECK(issue_type IN ('amount_mismatch', 'underpaid', 'overpaid', 'duplicate_webhook', 'unknown_order', 'cancelled_order', 'currency_mismatch')),
  expected_amount INTEGER,
  received_amount INTEGER,
  details_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'resolved', 'ignored')),
  resolved_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  resolution_note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_reconciliation_order_id 
ON payment_reconciliation_logs(order_id);

CREATE INDEX IF NOT EXISTS idx_reconciliation_status 
ON payment_reconciliation_logs(status);

CREATE INDEX IF NOT EXISTS idx_reconciliation_created 
ON payment_reconciliation_logs(created_at DESC);
