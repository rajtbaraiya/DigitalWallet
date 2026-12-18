import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { pool, startServer } from './helpers.js';

let s;
before(async () => { s = await startServer({ workers: 4 }); });
after(async () => { await s.stop(); });

const pay = (from, to, amount, key = randomUUID(), note) =>
  s.apiRetry('POST', '/v1/payments', { token: from.token, key, body: { to_user_id: to.id, amount, note } });

describe('core wallet', () => {
  test('add money, pay a user, see balance and history', async () => {
    const asha = await s.newUser('Asha');
    const shop = await s.newUser('Chai Shop', 'MERCHANT');

    await s.topUp(asha, 50_000); // ₹500
    const r = await s.api('POST', '/v1/payments', {
      token: asha.token, key: randomUUID(), body: { to_phone: shop.phone, amount: 12_050, note: 'tea' },
    });
    assert.equal(r.status, 201);
    assert.equal(r.body.balance, 37_950);
    assert.equal(r.body.transaction.counterparty.name, 'Chai Shop');

    assert.equal(await s.balance(asha), 37_950);
    assert.equal(await s.balance(shop), 12_050);

    const h = await s.api('GET', '/v1/wallet/transactions', { token: asha.token });
    assert.equal(h.body.items.length, 2);
    assert.deepEqual(h.body.items.map((i) => [i.type, i.direction, i.amount, i.balance_after]), [
      ['TRANSFER', 'DEBIT', 12_050, 37_950],
      ['TOPUP', 'CREDIT', 50_000, 50_000],
    ]);

    const one = await s.api('GET', `/v1/transactions/${r.body.transaction.id}`, { token: shop.token });
    assert.equal(one.body.direction, 'CREDIT');
  });

  test('history is paginated', async () => {
    const u = await s.newUser();
    for (let i = 0; i < 5; i++) await s.topUp(u, 100 + i);
    const p1 = await s.api('GET', '/v1/wallet/transactions?limit=3', { token: u.token });
    const p2 = await s.api('GET', `/v1/wallet/transactions?limit=3&cursor=${p1.body.next_cursor}`, { token: u.token });
    assert.deepEqual([...p1.body.items, ...p2.body.items].map((i) => i.amount), [104, 103, 102, 101, 100]);
    assert.equal(p2.body.next_cursor, null);
  });

  test('rejects bad input and unauthenticated calls', async () => {
    const u = await s.newUser();
    const v = await s.newUser();
    const cases = [
      [{ to_user_id: v.id, amount: 10.5 }, 'INVALID_AMOUNT'],
      [{ to_user_id: v.id, amount: -100 }, 'INVALID_AMOUNT'],
      [{ to_user_id: v.id, amount: '100' }, 'INVALID_AMOUNT'],
      [{ to_user_id: v.id, amount: 1e12 }, 'AMOUNT_TOO_LARGE'],
    ];
    for (const [body, code] of cases) {
      const r = await s.api('POST', '/v1/payments', { token: u.token, key: randomUUID(), body });
      assert.equal(r.body.error.code, code);
    }
    assert.equal((await s.api('POST', '/v1/payments', { token: u.token, body: { to_user_id: v.id, amount: 1 } })).status, 400);
    assert.equal((await s.api('GET', '/v1/wallet/balance', { token: 'nope' })).status, 401);
    await s.topUp(u, 100);
    const self = await pay(u, u, 10);
    assert.equal(self.body.error.code, 'CANNOT_PAY_SELF');
  });
});

describe('a request sent twice is carried out once', () => {
  test('sequential retry returns the saved result and moves no money', async () => {
    const a = await s.newUser();
    const b = await s.newUser();
    await s.topUp(a, 10_000);
    const key = randomUUID();
    const first = await pay(a, b, 3_000, key);
    const second = await pay(a, b, 3_000, key);
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.equal(second.replayed, true);
    assert.equal(second.body.transaction.id, first.body.transaction.id);
    assert.equal(await s.balance(a), 7_000);
    assert.equal(await s.balance(b), 3_000);
  });

  test('25 copies arriving at the same instant create exactly one payment', async () => {
    const a = await s.newUser();
    const b = await s.newUser();
    await s.topUp(a, 10_000);
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: 25 }, () => pay(a, b, 1_000, key)));
    assert.ok(results.every((r) => r.status === 201));
    assert.equal(new Set(results.map((r) => r.body.transaction.id)).size, 1);
    assert.equal(results.filter((r) => !r.replayed).length, 1);
    assert.equal(await s.balance(a), 9_000);
    assert.equal(await s.balance(b), 1_000);
  });

  test('re-using a key for a different request is refused', async () => {
    const a = await s.newUser();
    const b = await s.newUser();
    await s.topUp(a, 10_000);
    const key = randomUUID();
    await pay(a, b, 1_000, key);
    const r = await pay(a, b, 2_000, key);
    assert.equal(r.status, 422);
    assert.equal(r.body.error.code, 'IDEMPOTENCY_KEY_REUSED');
    assert.equal(await s.balance(a), 9_000);
  });

  test('a declined payment stays declined on retry', async () => {
    const a = await s.newUser();
    const b = await s.newUser();
    const key = randomUUID();
    const first = await pay(a, b, 500, key);
    assert.equal(first.body.error.code, 'INSUFFICIENT_FUNDS');
    await s.topUp(a, 1_000);
    const retry = await pay(a, b, 500, key);
    assert.equal(retry.replayed, true);
    assert.equal(retry.body.error.code, 'INSUFFICIENT_FUNDS');
    assert.equal(await s.balance(a), 1_000);
  });

  test('the same bank credit cannot be applied twice, even with a new key', async () => {
    const a = await s.newUser();
    const body = { amount: 5_000, bank_reference: `UTR-${randomUUID()}` };
    const r1 = await s.apiRetry('POST', '/v1/wallet/topup', { token: a.token, key: randomUUID(), body });
    const r2 = await s.apiRetry('POST', '/v1/wallet/topup', { token: a.token, key: randomUUID(), body });
    assert.equal(r1.status, 201);
    assert.equal(r2.status, 409);
    assert.equal(r2.body.error.code, 'DUPLICATE_BANK_REFERENCE');
    assert.equal(await s.balance(a), 5_000);
  });
});

describe('balance never goes below zero', () => {
  test('50 simultaneous ₹1 payments from a ₹10 wallet: exactly 10 succeed', async () => {
    const a = await s.newUser();
    const b = await s.newUser();
    await s.topUp(a, 1_000);
    const results = await Promise.all(Array.from({ length: 50 }, () => pay(a, b, 100)));
    assert.equal(results.filter((r) => r.status === 201).length, 10);
    assert.ok(results.filter((r) => r.status !== 201).every((r) => r.body.error.code === 'INSUFFICIENT_FUNDS'));
    assert.equal(await s.balance(a), 0);
    assert.equal(await s.balance(b), 1_000);
  });

  test('withdrawing more than the balance is refused', async () => {
    const a = await s.newUser();
    await s.topUp(a, 1_000);
    const r = await s.apiRetry('POST', '/v1/wallet/withdraw', { token: a.token, key: randomUUID(), body: { amount: 1_001 } });
    assert.equal(r.body.error.code, 'INSUFFICIENT_FUNDS');
    const ok = await s.apiRetry('POST', '/v1/wallet/withdraw', { token: a.token, key: randomUUID(), body: { amount: 1_000 } });
    assert.equal(ok.status, 201);
    assert.equal(await s.balance(a), 0);
  });
});

describe('many payments at the same moment leave every balance correct', () => {
  test('1,000 random concurrent payments across 4 processes', async () => {
    const users = await Promise.all(Array.from({ length: 10 }, (_, i) => s.newUser(`P${i}`)));
    const START = 100_000;
    await Promise.all(users.map((u) => s.topUp(u, START)));

    const expected = new Map(users.map((u) => [u.id, START]));
    const tasks = Array.from({ length: 1000 }, () => {
      const from = users[Math.floor(Math.random() * users.length)];
      let to;
      do to = users[Math.floor(Math.random() * users.length)]; while (to === from);
      const amount = 1 + Math.floor(Math.random() * 30_000);
      return async () => {
        const r = await pay(from, to, amount);
        if (r.status === 201) {
          expected.set(from.id, expected.get(from.id) - amount);
          expected.set(to.id, expected.get(to.id) + amount);
        } else {
          assert.equal(r.body.error.code, 'INSUFFICIENT_FUNDS');
        }
        return r.status;
      };
    });
    const statuses = await pool(tasks, 100);
    assert.ok(statuses.filter((x) => x === 201).length > 500, 'most payments should succeed');

    let total = 0;
    for (const u of users) {
      const bal = await s.balance(u);
      assert.ok(bal >= 0);
      assert.equal(bal, expected.get(u.id), `balance of ${u.name}`);
      total += bal;
    }
    assert.equal(total, START * users.length, 'no money created or destroyed');
  });
});

describe('every rupee is traceable', () => {
  test('reconciliation passes after all of the above', async () => {
    const r = await s.api('GET', '/admin/reconciliation', { admin: true });
    assert.equal(r.status, 200, JSON.stringify(r.body.checks.filter((c) => !c.ok)));
    assert.equal(r.body.ok, true);
    assert.equal(r.body.totals_now.money_in_user_wallets, r.body.totals_now.required_bank_balance);
    const d = r.body.day_summary;
    assert.equal(d.closing_user_float, d.opening_user_float + d.topups - d.withdrawals);
  });

  test('reconciliation needs the admin key', async () => {
    assert.equal((await s.api('GET', '/admin/reconciliation')).status, 401);
  });
});
