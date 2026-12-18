import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AppError } from './errors.js';
import { SYSTEM_ACCOUNTS, stmt, withSnapshot, withTransaction } from './db.js';

/** Largest single transaction: ₹1,00,000 (in paise). */
export const MAX_TXN_AMOUNT = 10_000_000;

const now = () => new Date().toISOString();
const hashToken = (token) => createHash('sha256').update(token).digest('hex');

// ---------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------

export function validateAmount(amount) {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new AppError(400, 'INVALID_AMOUNT', 'amount must be a positive whole number of paise (₹1 = 100)');
  }
  if (amount > MAX_TXN_AMOUNT) {
    throw new AppError(400, 'AMOUNT_TOO_LARGE', `amount must not exceed ${MAX_TXN_AMOUNT} paise`);
  }
}

function optionalText(value, field, max) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > max) {
    throw new AppError(400, 'INVALID_FIELD', `${field} must be a string of at most ${max} characters`);
  }
  return value.trim() || null;
}

// ---------------------------------------------------------------------------------------------
// Users & accounts
// ---------------------------------------------------------------------------------------------

function publicUser(u) {
  return { id: u.id, name: u.name, phone: u.phone, kind: u.kind, created_at: u.created_at };
}

export function createUser(db, { name, phone, kind = 'PERSONAL' } = {}) {
  if (typeof name !== 'string' || !name.trim() || name.length > 100) {
    throw new AppError(400, 'INVALID_NAME', 'name is required (max 100 characters)');
  }
  if (typeof phone !== 'string' || !/^\+?[0-9]{10,15}$/.test(phone)) {
    throw new AppError(400, 'INVALID_PHONE', 'phone must be 10-15 digits, optionally starting with +');
  }
  if (!['PERSONAL', 'MERCHANT'].includes(kind)) {
    throw new AppError(400, 'INVALID_KIND', 'kind must be PERSONAL or MERCHANT');
  }

  const token = `wlt_${randomBytes(24).toString('hex')}`;
  const user = { id: `usr_${randomUUID()}`, name: name.trim(), phone, kind, created_at: now() };

  withTransaction(db, () => {
    if (stmt(db, 'SELECT 1 FROM users WHERE phone = ?').get(phone)) {
      throw new AppError(409, 'PHONE_TAKEN', 'A user with this phone number already exists');
    }
    stmt(db, 'INSERT INTO users (id, name, phone, kind, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(user.id, user.name, user.phone, user.kind, hashToken(token), user.created_at);
    stmt(db, `INSERT INTO accounts (id, owner_type, user_id, balance, created_at) VALUES (?, 'USER', ?, 0, ?)`)
      .run(`acc_${randomUUID()}`, user.id, user.created_at);
  });

  // The token is shown exactly once; only its hash is stored.
  return { user: publicUser(user), token };
}

export function authenticate(db, token) {
  if (!token) return null;
  return stmt(db, 'SELECT * FROM users WHERE token_hash = ?').get(hashToken(token)) ?? null;
}

export function findUserByPhone(db, phone) {
  const u = stmt(db, 'SELECT * FROM users WHERE phone = ?').get(phone);
  return u ? { id: u.id, name: u.name, kind: u.kind } : null;
}

function userAccount(db, userId) {
  const acc = stmt(db, 'SELECT id, balance, currency FROM accounts WHERE user_id = ?').get(userId);
  if (!acc) throw new AppError(404, 'ACCOUNT_NOT_FOUND', 'Wallet not found');
  return acc;
}

function systemAccount(db, code) {
  const acc = stmt(db, 'SELECT id FROM accounts WHERE code = ?').get(code);
  if (!acc) throw new AppError(500, 'SYSTEM_ACCOUNT_MISSING', `System account ${code} missing`);
  return acc;
}

export function getBalance(db, user) {
  const acc = userAccount(db, user.id);
  return { account_id: acc.id, balance: acc.balance, currency: acc.currency };
}

// ---------------------------------------------------------------------------------------------
// Posting: the ONLY place money moves
// ---------------------------------------------------------------------------------------------

/**
 * Move `amount` from one account to another and write both ledger entries.
 * Must be called inside a write transaction.
 *
 * The debit is a conditional UPDATE: it only succeeds when the balance covers the amount, so the
 * check and the change are one atomic step. There is no gap where two payments both read "enough
 * money" and both spend it. The CHECK constraint on accounts is a second guard.
 */
function post(db, { type, debitAccountId, creditAccountId, amount, initiatedBy, externalRef = null, note = null }) {
  const createdAt = now();
  const id = `txn_${randomUUID()}`;

  const debit = stmt(
    db,
    `UPDATE accounts SET balance = balance - ?
     WHERE id = ? AND (owner_type = 'SYSTEM' OR balance >= ?)
     RETURNING balance`,
  ).get(amount, debitAccountId, amount);
  if (!debit) throw new AppError(422, 'INSUFFICIENT_FUNDS', 'Your balance is too low for this payment');

  const credit = stmt(db, 'UPDATE accounts SET balance = balance + ? WHERE id = ? RETURNING balance')
    .get(amount, creditAccountId);
  if (!credit) throw new AppError(500, 'ACCOUNT_NOT_FOUND', 'Credit account missing');

  stmt(
    db,
    `INSERT INTO transactions
       (id, type, status, amount, currency, debit_account_id, credit_account_id, initiated_by, external_ref, note, created_at)
     VALUES (?, ?, 'COMPLETED', ?, 'INR', ?, ?, ?, ?, ?, ?)`,
  ).run(id, type, amount, debitAccountId, creditAccountId, initiatedBy, externalRef, note, createdAt);

  const entry = stmt(
    db,
    'INSERT INTO ledger_entries (transaction_id, account_id, amount, balance_after, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  entry.run(id, debitAccountId, -amount, debit.balance, createdAt);
  entry.run(id, creditAccountId, amount, credit.balance, createdAt);

  return {
    id,
    type,
    status: 'COMPLETED',
    amount,
    currency: 'INR',
    note,
    external_ref: externalRef,
    created_at: createdAt,
    debitBalance: debit.balance,
    creditBalance: credit.balance,
  };
}

function txnView({ debitBalance, creditBalance, ...txn }, extra) {
  return { ...txn, ...extra };
}

// ---------------------------------------------------------------------------------------------
// Operations (each must run inside runIdempotent, which provides the transaction)
// ---------------------------------------------------------------------------------------------

/** Money in from the bank. bank_reference is the bank's own id for the credit and may be used once. */
export function topUp(db, user, { amount, bank_reference }) {
  const ref = optionalText(bank_reference, 'bank_reference', 64);
  if (!ref) throw new AppError(400, 'BANK_REFERENCE_REQUIRED', 'bank_reference is required');

  if (stmt(db, `SELECT 1 FROM transactions WHERE type = 'TOPUP' AND external_ref = ?`).get(ref)) {
    throw new AppError(409, 'DUPLICATE_BANK_REFERENCE', 'This bank transfer has already been credited');
  }
  const wallet = userAccount(db, user.id);
  const txn = post(db, {
    type: 'TOPUP',
    debitAccountId: systemAccount(db, SYSTEM_ACCOUNTS.BANK_SETTLEMENT).id,
    creditAccountId: wallet.id,
    amount,
    initiatedBy: user.id,
    externalRef: ref,
    note: 'Added money from bank',
  });
  return {
    status: 201,
    body: { transaction: txnView(txn, { direction: 'CREDIT' }), balance: txn.creditBalance },
  };
}

/** Pay another user (a person or a shop), found by id or phone. */
export function transfer(db, user, { to_user_id, to_phone, amount, note }) {
  const cleanNote = optionalText(note, 'note', 140);
  let recipient = null;
  if (typeof to_user_id === 'string') {
    recipient = stmt(db, 'SELECT id, name, kind FROM users WHERE id = ?').get(to_user_id);
  } else if (typeof to_phone === 'string') {
    recipient = stmt(db, 'SELECT id, name, kind FROM users WHERE phone = ?').get(to_phone);
  } else {
    throw new AppError(400, 'RECIPIENT_REQUIRED', 'Provide to_user_id or to_phone');
  }
  if (!recipient) throw new AppError(404, 'RECIPIENT_NOT_FOUND', 'No user found for that recipient');
  if (recipient.id === user.id) throw new AppError(400, 'CANNOT_PAY_SELF', 'You cannot pay yourself');

  const txn = post(db, {
    type: 'TRANSFER',
    debitAccountId: userAccount(db, user.id).id,
    creditAccountId: userAccount(db, recipient.id).id,
    amount,
    initiatedBy: user.id,
    note: cleanNote,
  });
  return {
    status: 201,
    body: {
      transaction: txnView(txn, {
        direction: 'DEBIT',
        counterparty: { user_id: recipient.id, name: recipient.name, kind: recipient.kind },
      }),
      balance: txn.debitBalance,
    },
  };
}

/** Money out to the user's bank (e.g. a shop settling its takings). */
export function withdraw(db, user, { amount }) {
  const txn = post(db, {
    type: 'WITHDRAWAL',
    debitAccountId: userAccount(db, user.id).id,
    creditAccountId: systemAccount(db, SYSTEM_ACCOUNTS.BANK_SETTLEMENT).id,
    amount,
    initiatedBy: user.id,
    note: 'Withdrawn to bank',
  });
  return { status: 201, body: { transaction: txnView(txn, { direction: 'DEBIT' }), balance: txn.debitBalance } };
}

// ---------------------------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------------------------

const HISTORY_SQL = `
  SELECT le.id AS entry_id, le.amount, le.balance_after, le.created_at,
         t.id AS transaction_id, t.type, t.note, t.external_ref,
         ca.owner_type AS cp_owner_type, ca.code AS cp_code, u.id AS cp_user_id, u.name AS cp_name, u.kind AS cp_kind
  FROM ledger_entries le
  JOIN transactions t   ON t.id = le.transaction_id
  JOIN ledger_entries o ON o.transaction_id = le.transaction_id AND o.id <> le.id
  JOIN accounts ca      ON ca.id = o.account_id
  LEFT JOIN users u     ON u.id = ca.user_id
  WHERE le.account_id = ? AND le.id < ?
  ORDER BY le.id DESC
  LIMIT ?`;

function historyRow(r) {
  return {
    transaction_id: r.transaction_id,
    type: r.type,
    direction: r.amount > 0 ? 'CREDIT' : 'DEBIT',
    amount: Math.abs(r.amount),
    balance_after: r.balance_after,
    note: r.note,
    external_ref: r.external_ref,
    counterparty:
      r.cp_owner_type === 'USER'
        ? { user_id: r.cp_user_id, name: r.cp_name, kind: r.cp_kind }
        : { system: r.cp_code },
    created_at: r.created_at,
  };
}

export function history(db, user, { limit = 20, cursor } = {}) {
  const lim = Math.min(Math.max(Number.parseInt(limit, 10) || 20, 1), 100);
  const before = cursor ? Number.parseInt(cursor, 10) : Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(before)) throw new AppError(400, 'INVALID_CURSOR', 'cursor is invalid');

  const acc = userAccount(db, user.id);
  const rows = stmt(db, HISTORY_SQL).all(acc.id, before, lim + 1);
  const page = rows.slice(0, lim);
  return {
    items: page.map(historyRow),
    next_cursor: rows.length > lim ? String(page[page.length - 1].entry_id) : null,
  };
}

export function getTransaction(db, user, id) {
  const acc = userAccount(db, user.id);
  const row = stmt(db, HISTORY_SQL.replace('le.id < ?', 'le.transaction_id = ?')).get(acc.id, id, 1);
  if (!row) throw new AppError(404, 'TRANSACTION_NOT_FOUND', 'Transaction not found');
  return historyRow(row);
}

// ---------------------------------------------------------------------------------------------
// Reconciliation: "every rupee must be traceable at the end of the day"
// ---------------------------------------------------------------------------------------------

export function reconcile(db, { date } = {}) {
  const day = date ?? new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day))) {
    throw new AppError(400, 'INVALID_DATE', 'date must be YYYY-MM-DD');
  }
  const start = `${day}T00:00:00.000Z`;
  const end = new Date(Date.parse(start) + 86_400_000).toISOString();

  return withSnapshot(db, () => {
    const q = (sql, ...args) => db.prepare(sql).all(...args);
    const checks = [];
    const check = (name, description, failures) =>
      checks.push({ name, description, ok: failures.length === 0, failures: failures.slice(0, 20) });

    check(
      'transactions_balanced',
      'Every transaction has exactly two ledger entries that sum to zero',
      q(`SELECT t.id, COUNT(le.id) AS entries, COALESCE(SUM(le.amount), 0) AS net
         FROM transactions t LEFT JOIN ledger_entries le ON le.transaction_id = t.id
         GROUP BY t.id HAVING entries <> 2 OR net <> 0 OR MIN(le.amount) <> -t.amount OR MAX(le.amount) <> t.amount`),
    );
    check(
      'balances_match_ledger',
      'Every stored balance equals the sum of its ledger entries',
      q(`SELECT a.id, a.balance, COALESCE(SUM(le.amount), 0) AS ledger_sum
         FROM accounts a LEFT JOIN ledger_entries le ON le.account_id = a.id
         GROUP BY a.id HAVING a.balance <> ledger_sum`),
    );
    check(
      'running_balances_consistent',
      'Each entry balance_after = previous balance_after + amount (no gaps or edits)',
      q(`SELECT id, account_id FROM (
           SELECT id, account_id, amount, balance_after,
                  LAG(balance_after, 1, 0) OVER (PARTITION BY account_id ORDER BY id) AS prev
           FROM ledger_entries)
         WHERE prev + amount <> balance_after`),
    );
    check(
      'no_negative_wallets',
      'No user wallet is below zero',
      q(`SELECT id, balance FROM accounts WHERE owner_type = 'USER' AND balance < 0`),
    );
    const total = db.prepare('SELECT COALESCE(SUM(balance), 0) AS total FROM accounts').get().total;
    check('system_sums_to_zero', 'All balances (wallets + settlement) sum to zero', total === 0 ? [] : [{ total }]);

    // Daily movement report
    const byType = q(
      `SELECT type, COUNT(*) AS count, SUM(amount) AS total FROM transactions
       WHERE created_at >= ? AND created_at < ? GROUP BY type`,
      start,
      end,
    );
    const sumType = (t) => byType.find((r) => r.type === t)?.total ?? 0;
    const floatAt = (ts) =>
      db.prepare(
        `SELECT COALESCE(SUM(le.amount), 0) AS f FROM ledger_entries le
         JOIN accounts a ON a.id = le.account_id
         WHERE a.owner_type = 'USER' AND le.created_at < ?`,
      ).get(ts).f;
    const opening = floatAt(start);
    const closing = floatAt(end);
    const expected = opening + sumType('TOPUP') - sumType('WITHDRAWAL');
    check(
      'daily_float_traceable',
      'Closing wallet money = opening + top-ups - withdrawals for the day',
      closing === expected ? [] : [{ opening, closing, expected }],
    );

    const userFloat = db.prepare(`SELECT COALESCE(SUM(balance), 0) AS f FROM accounts WHERE owner_type = 'USER'`).get().f;
    const settlement = db.prepare('SELECT balance FROM accounts WHERE code = ?').get(SYSTEM_ACCOUNTS.BANK_SETTLEMENT).balance;

    return {
      ok: checks.every((c) => c.ok),
      generated_at: now(),
      date: day,
      day_summary: {
        opening_user_float: opening,
        topups: sumType('TOPUP'),
        withdrawals: sumType('WITHDRAWAL'),
        transfers_volume: sumType('TRANSFER'),
        closing_user_float: closing,
        transactions: byType,
      },
      totals_now: {
        money_in_user_wallets: userFloat,
        bank_settlement_balance: settlement,
        // The pooled bank account must hold at least this much real money.
        required_bank_balance: -settlement,
      },
      checks,
    };
  });
}
