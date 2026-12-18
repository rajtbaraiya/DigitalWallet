// End-of-day reconciliation from the command line.
// Usage: npm run reconcile -- [YYYY-MM-DD]
import { resolve } from 'node:path';
import { openDb } from '../src/db.js';
import { reconcile } from '../src/wallet.js';

const db = openDb(resolve(process.env.DB_FILE ?? 'data/wallet.db'));
const report = reconcile(db, { date: process.argv[2] });
db.close();

const rupees = (p) => `₹${(p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;
const s = report.day_summary;
console.log(`Reconciliation for ${report.date}\n`);
console.log(`  Opening money in wallets : ${rupees(s.opening_user_float)}`);
console.log(`  + Top-ups from bank      : ${rupees(s.topups)}`);
console.log(`  - Withdrawals to bank    : ${rupees(s.withdrawals)}`);
console.log(`  = Closing money in wallets: ${rupees(s.closing_user_float)}`);
console.log(`  (Payments between users  : ${rupees(s.transfers_volume)})`);
console.log(`\n  Bank account must hold   : ${rupees(report.totals_now.required_bank_balance)}\n`);
for (const c of report.checks) {
  console.log(`  ${c.ok ? 'PASS' : 'FAIL'}  ${c.description}`);
  for (const f of c.failures) console.log(`        ${JSON.stringify(f)}`);
}
console.log(`\n${report.ok ? 'All checks passed.' : 'RECONCILIATION FAILED.'}`);
process.exit(report.ok ? 0 : 1);
