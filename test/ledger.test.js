// Database-level guarantees, tested directly without HTTP.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { migrate, openDb, withTransaction } from '../src/db.js';
import { createUser, reconcile, topUp } from '../src/wallet.js';

function fresh() {
  const db = openDb(':memory:');
  migrate(db);
  return db;
}

test('ledger entries and transactions cannot be edited or deleted', () => {
  const db = fresh();
  const { user } = createUser(db, { name: 'A', phone: '9000000001' });
  withTransaction(db, () => topUp(db, user, { amount: 500, bank_reference: 'R1' }));
  assert.throws(() => db.exec('UPDATE ledger_entries SET amount = 999999'), /append-only/);
  assert.throws(() => db.exec('DELETE FROM ledger_entries'), /append-only/);
  assert.throws(() => db.exec(`UPDATE transactions SET amount = 1`), /append-only/);
  assert.throws(() => db.exec('DELETE FROM transactions'), /append-only/);
});

test('the database itself refuses a negative wallet balance', () => {
  const db = fresh();
  createUser(db, { name: 'A', phone: '9000000002' });
  assert.throws(() => db.exec(`UPDATE accounts SET balance = -1 WHERE owner_type = 'USER'`), /CHECK constraint/);
});

test('reconciliation detects a balance that was tampered with', () => {
  const db = fresh();
  const { user } = createUser(db, { name: 'A', phone: '9000000003' });
  withTransaction(db, () => topUp(db, user, { amount: 500, bank_reference: 'R2' }));
  assert.equal(reconcile(db).ok, true);
  db.exec(`UPDATE accounts SET balance = balance + 100 WHERE owner_type = 'USER'`);
  const report = reconcile(db);
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.checks.filter((c) => !c.ok).map((c) => c.name),
    ['balances_match_ledger', 'system_sums_to_zero'],
  );
});
