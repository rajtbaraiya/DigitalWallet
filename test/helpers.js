import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export const ADMIN_KEY = 'test-admin-key';

/** Start the real server (optionally as a multi-process cluster) on a throwaway database. */
export async function startServer({ workers = 4 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wallet-test-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', 'src/server.js'],
    {
      env: { ...process.env, PORT: String(port), DB_FILE: join(dir, 'wallet.db'), WORKERS: String(workers), ADMIN_KEY },
      stdio: ['ignore', 'ignore', 'inherit'],
    },
  );
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${base}/health`)).ok) break;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }

  let phone = 9000000000 + Math.floor(Math.random() * 1000000);

  async function api(method, path, { token, body, key, admin } = {}) {
    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    if (key) headers['idempotency-key'] = key;
    if (admin) headers['x-admin-key'] = ADMIN_KEY;
    const res = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json(), replayed: res.headers.get('idempotent-replayed') === 'true' };
  }

  /** Retry 503 (busy) with the SAME key, exactly as a real client should. */
  async function apiRetry(method, path, opts) {
    for (;;) {
      const r = await api(method, path, opts);
      if (r.status !== 503) return r;
      await new Promise((res) => setTimeout(res, 20));
    }
  }

  async function newUser(name = 'User', kind = 'PERSONAL') {
    const r = await api('POST', '/v1/users', { body: { name, phone: String(phone++), kind } });
    if (r.status !== 201) throw new Error(JSON.stringify(r.body));
    return { ...r.body.user, token: r.body.token };
  }

  async function topUp(user, amount) {
    const r = await apiRetry('POST', '/v1/wallet/topup', {
      token: user.token, key: randomUUID(), body: { amount, bank_reference: `BANK-${randomUUID()}` },
    });
    if (r.status !== 201) throw new Error(JSON.stringify(r.body));
    return r;
  }

  async function balance(user) {
    return (await api('GET', '/v1/wallet/balance', { token: user.token })).body.balance;
  }

  async function stop() {
    child.kill();
    await new Promise((r) => setTimeout(r, 300));
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold the file briefly */ }
  }

  return { base, api, apiRetry, newUser, topUp, balance, stop };
}

/** Run async tasks with at most `limit` in flight. */
export async function pool(tasks, limit) {
  const results = new Array(tasks.length);
  let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await tasks[i]();
    }
  }));
  return results;
}
