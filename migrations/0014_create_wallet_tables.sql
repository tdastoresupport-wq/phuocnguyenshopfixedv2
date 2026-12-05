-- ==============================================================================
-- Migration 0014: Customer Wallet, Ledger & Top-up System
-- ZevX Store V2 — Financial Core & Customer Wallet Integration
-- ==============================================================================

-- 1. BẢNG wallet_accounts: Tài khoản ví người dùng (1-1 với users)
CREATE TABLE IF NOT EXISTS wallet_accounts (
  id TEXT PRIMARY KEY,
  user_id TEXT UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  balance INTEGER NOT NULL DEFAULT 0 CHECK(balance >= 0),
  currency TEXT NOT NULL DEFAULT 'VND',
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'frozen', 'closed')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_wallet_accounts_user 
ON wallet_accounts(user_id);

CREATE INDEX IF NOT EXISTS idx_wallet_accounts_status 
ON wallet_accounts(status);

-- 2. BẢNG wallet_topups: Phiên nạp tiền vào ví
CREATE TABLE IF NOT EXISTS wallet_topups (
  id TEXT PRIMARY KEY,
  topup_code TEXT UNIQUE NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  requested_amount INTEGER NOT NULL CHECK(requested_amount > 0),
  received_amount INTEGER NOT NULL DEFAULT 0 CHECK(received_amount >= 0),
  currency TEXT NOT NULL DEFAULT 'VND',
  provider TEXT NOT NULL CHECK(provider IN ('sepay', 'manual')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'completed', 'failed', 'expired', 'reconciled')),
  payment_reference TEXT NOT NULL,
  provider_transaction_id TEXT,
  qr_code_url TEXT,
  instructions TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  paid_at TEXT,
  metadata TEXT
);

CREATE INDEX IF NOT EXISTS idx_wallet_topups_code 
ON wallet_topups(topup_code);

CREATE INDEX IF NOT EXISTS idx_wallet_topups_user 
ON wallet_topups(user_id);

CREATE INDEX IF NOT EXISTS idx_wallet_topups_status 
ON wallet_topups(status);

CREATE INDEX IF NOT EXISTS idx_wallet_topups_created 
ON wallet_topups(created_at DESC);

-- 3. BẢNG wallet_ledger_entries: Sổ cái tài chính bất biến (Append-only Financial Ledger)
CREATE TABLE IF NOT EXISTS wallet_ledger_entries (
  id TEXT PRIMARY KEY,
  wallet_id TEXT NOT NULL REFERENCES wallet_accounts(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  entry_type TEXT NOT NULL CHECK(entry_type IN ('topup', 'order_payment', 'manual_credit', 'manual_debit', 'reversal', 'refund_to_wallet', 'goodwill_credit')),
  amount INTEGER NOT NULL, -- Số tiền nguyên VND biến thiên (+ cộng, - trừ)
  balance_after INTEGER NOT NULL CHECK(balance_after >= 0),
  currency TEXT NOT NULL DEFAULT 'VND',
  reference_type TEXT, -- 'topup', 'order', 'manual', 'ticket', 'reversal'
  reference_id TEXT, -- topup_code, order_code, ticket ID
  idempotency_key TEXT UNIQUE,
  actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  reason TEXT NOT NULL,
  metadata TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_wallet_ledger_wallet 
ON wallet_ledger_entries(wallet_id);

CREATE INDEX IF NOT EXISTS idx_wallet_ledger_user 
ON wallet_ledger_entries(user_id);

CREATE INDEX IF NOT EXISTS idx_wallet_ledger_created 
ON wallet_ledger_entries(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_wallet_ledger_idempotency 
ON wallet_ledger_entries(idempotency_key);
