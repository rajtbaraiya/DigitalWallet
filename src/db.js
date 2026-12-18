import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const SCHEMA = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

export const SYSTEM_ACCOUNTS = {
  // Mirror of the pooled bank account that holds the real money behind every wallet.
  // Top-ups debit it, withdrawals credit it, so its balance is always -(total money in user wallets).
  BANK_SETTLEMENT: 'BANK_SETTLEMENT',
};

export function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');      // readers never block the writer
  db.exec('PRAGMA synchronous = FULL');      // a committed payment survives a power cut
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 10000');    // wait for the write lock instead of failing at once
  return db;
}

export function migrate(db) {
  db.exec(SCHEMA);
  const insert = db.prepare(
    `INSERT OR IGNORE INTO accounts (id, owner_type, code, balance, created_at)
     VALUES (?, 'SYSTEM', ?, 0, ?)`,
  );
  for (const code of Object.values(SYSTEM_ACCOUNTS)) {
    insert.run(`acc_sys_${code.toLowerCase()}_${randomUUID().slice(0, 8)}`, code, new Date().toISOString());
  }
}

/**
 * Run fn inside a write transaction. BEGIN IMMEDIATE takes the write lock up front, so two
 * processes can never interleave reads and writes on the same balances.
 */
export function withTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }
}

/** Read-only snapshot (WAL gives a consistent view for the whole transaction). */
export function withSnapshot(db, fn) {
  db.exec('BEGIN');
  try {
    return fn();
  } finally {
    db.exec('COMMIT');
  }
}

const cache = new WeakMap();
/** Prepared-statement cache, one per connection. */
export function stmt(db, sql) {
  let map = cache.get(db);
  if (!map) cache.set(db, (map = new Map()));
  let s = map.get(sql);
  if (!s) map.set(sql, (s = db.prepare(sql)));
  return s;
}
