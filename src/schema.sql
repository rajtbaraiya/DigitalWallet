-- All money is stored as INTEGER paise (1 rupee = 100 paise). No floats anywhere.

CREATE TABLE IF NOT EXISTS users (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  phone       TEXT NOT NULL UNIQUE,
  kind        TEXT NOT NULL CHECK (kind IN ('PERSONAL', 'MERCHANT')),
  token_hash  TEXT NOT NULL UNIQUE,          -- sha256 of the API token; the token itself is never stored
  created_at  TEXT NOT NULL
);

-- One wallet account per user, plus SYSTEM accounts (e.g. BANK_SETTLEMENT).
-- `balance` is a cached value. The ledger is the source of truth and reconciliation proves they agree.
CREATE TABLE IF NOT EXISTS accounts (
  id          TEXT PRIMARY KEY,
  owner_type  TEXT NOT NULL CHECK (owner_type IN ('USER', 'SYSTEM')),
  user_id     TEXT UNIQUE REFERENCES users(id),
  code        TEXT UNIQUE,
  currency    TEXT NOT NULL DEFAULT 'INR',
  balance     INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  -- Last line of defence: the database itself refuses a negative user balance.
  CHECK (owner_type = 'SYSTEM' OR balance >= 0),
  CHECK ((owner_type = 'USER' AND user_id IS NOT NULL) OR (owner_type = 'SYSTEM' AND code IS NOT NULL))
);

-- One row per money movement. Always moves `amount` from exactly one account to exactly one other.
CREATE TABLE IF NOT EXISTS transactions (
  id                 TEXT PRIMARY KEY,
  type               TEXT NOT NULL CHECK (type IN ('TOPUP', 'TRANSFER', 'WITHDRAWAL')),
  status             TEXT NOT NULL CHECK (status IN ('COMPLETED')),
  amount             INTEGER NOT NULL CHECK (amount > 0),
  currency           TEXT NOT NULL DEFAULT 'INR',
  debit_account_id   TEXT NOT NULL REFERENCES accounts(id),
  credit_account_id  TEXT NOT NULL REFERENCES accounts(id),
  initiated_by       TEXT REFERENCES users(id),
  external_ref       TEXT,                    -- bank reference for top-ups
  note               TEXT,
  created_at         TEXT NOT NULL,
  CHECK (debit_account_id <> credit_account_id)
);
-- A bank credit can only ever be applied once, even if the bank (or client) replays it with a new key.
CREATE UNIQUE INDEX IF NOT EXISTS ux_transactions_external_ref
  ON transactions(type, external_ref) WHERE external_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_transactions_created_at ON transactions(created_at);

-- Double-entry ledger. Every transaction writes exactly two rows whose amounts sum to zero.
-- amount is signed: positive = money into the account, negative = money out.
CREATE TABLE IF NOT EXISTS ledger_entries (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  transaction_id  TEXT NOT NULL REFERENCES transactions(id),
  account_id      TEXT NOT NULL REFERENCES accounts(id),
  amount          INTEGER NOT NULL CHECK (amount <> 0),
  balance_after   INTEGER NOT NULL,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_ledger_account ON ledger_entries(account_id, id);
CREATE INDEX IF NOT EXISTS ix_ledger_transaction ON ledger_entries(transaction_id);
CREATE INDEX IF NOT EXISTS ix_ledger_created_at ON ledger_entries(created_at);

-- Stored result of every money-moving request, keyed by (user, Idempotency-Key).
-- Written in the SAME database transaction as the money movement, so they commit or fail together.
CREATE TABLE IF NOT EXISTS idempotency_keys (
  user_id         TEXT NOT NULL REFERENCES users(id),
  key             TEXT NOT NULL,
  request_hash    TEXT NOT NULL,
  status_code     INTEGER NOT NULL,
  response_body   TEXT NOT NULL,
  transaction_id  TEXT REFERENCES transactions(id),
  created_at      TEXT NOT NULL,
  PRIMARY KEY (user_id, key)
);

-- The ledger and transactions are append-only. History is never rewritten; mistakes are fixed with
-- new, compensating transactions.
CREATE TRIGGER IF NOT EXISTS trg_ledger_no_update BEFORE UPDATE ON ledger_entries
BEGIN SELECT RAISE(ABORT, 'ledger_entries is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_ledger_no_delete BEFORE DELETE ON ledger_entries
BEGIN SELECT RAISE(ABORT, 'ledger_entries is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_transactions_no_update BEFORE UPDATE ON transactions
BEGIN SELECT RAISE(ABORT, 'transactions is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_transactions_no_delete BEFORE DELETE ON transactions
BEGIN SELECT RAISE(ABORT, 'transactions is append-only'); END;
