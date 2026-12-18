import { readFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { AppError, normalizeError } from './errors.js';
import { requestHash, runIdempotent, validateKey } from './idempotency.js';
import * as wallet from './wallet.js';

const MAX_BODY_BYTES = 16 * 1024;
const INDEX_HTML = readFileSync(new URL('../public/index.html', import.meta.url));

function send(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new AppError(413, 'BODY_TOO_LARGE', 'Request body is too large');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new AppError(400, 'INVALID_JSON', 'Request body must be valid JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError(400, 'INVALID_JSON', 'Request body must be a JSON object');
  }
  return body;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

export function createApp(db, { adminKey }) {
  function requireUser(req) {
    const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '');
    const user = match && wallet.authenticate(db, match[1]);
    if (!user) throw new AppError(401, 'UNAUTHORIZED', 'Send a valid "Authorization: Bearer <token>" header');
    return user;
  }

  /** Shared path for every money-moving request. */
  async function moneyRequest(req, res, path, operation) {
    const user = requireUser(req);
    const key = req.headers['idempotency-key'];
    validateKey(key);
    const body = await readJson(req);
    // Cheap validation before taking the write lock. These errors are not saved under the key,
    // so the client can fix the request and retry with the same key.
    wallet.validateAmount(body.amount);

    const result = runIdempotent(db, { userId: user.id, key, hash: requestHash('POST', path, body) }, () =>
      operation(user, body),
    );
    send(res, result.status, result.body, { 'idempotent-replayed': String(result.replayed) });
  }

  const routes = [
    ['GET', /^\/$/, (req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(INDEX_HTML);
    }],
    ['GET', /^\/health$/, (req, res) => send(res, 200, { status: 'ok', pid: process.pid })],

    ['POST', /^\/v1\/users$/, async (req, res) => send(res, 201, wallet.createUser(db, await readJson(req)))],
    ['GET', /^\/v1\/me$/, (req, res) => {
      const user = requireUser(req);
      send(res, 200, {
        user: { id: user.id, name: user.name, phone: user.phone, kind: user.kind },
        wallet: wallet.getBalance(db, user),
      });
    }],
    ['GET', /^\/v1\/users\/lookup$/, (req, res, url) => {
      requireUser(req);
      const found = wallet.findUserByPhone(db, url.searchParams.get('phone') ?? '');
      if (!found) throw new AppError(404, 'USER_NOT_FOUND', 'No user with that phone number');
      send(res, 200, found);
    }],

    ['GET', /^\/v1\/wallet\/balance$/, (req, res) => send(res, 200, wallet.getBalance(db, requireUser(req)))],
    ['GET', /^\/v1\/wallet\/transactions$/, (req, res, url) =>
      send(res, 200, wallet.history(db, requireUser(req), {
        limit: url.searchParams.get('limit') ?? undefined,
        cursor: url.searchParams.get('cursor') ?? undefined,
      }))],
    ['GET', /^\/v1\/transactions\/([\w-]+)$/, (req, res, url, [, id]) =>
      send(res, 200, wallet.getTransaction(db, requireUser(req), id))],

    ['POST', /^\/v1\/wallet\/topup$/, (req, res) =>
      moneyRequest(req, res, '/v1/wallet/topup', (user, body) => wallet.topUp(db, user, body))],
    ['POST', /^\/v1\/payments$/, (req, res) =>
      moneyRequest(req, res, '/v1/payments', (user, body) => wallet.transfer(db, user, body))],
    ['POST', /^\/v1\/wallet\/withdraw$/, (req, res) =>
      moneyRequest(req, res, '/v1/wallet/withdraw', (user, body) => wallet.withdraw(db, user, body))],

    ['GET', /^\/admin\/reconciliation$/, (req, res, url) => {
      if (!safeEqual(req.headers['x-admin-key'] ?? '', adminKey)) {
        throw new AppError(401, 'UNAUTHORIZED', 'Admin key required');
      }
      const report = wallet.reconcile(db, { date: url.searchParams.get('date') ?? undefined });
      send(res, report.ok ? 200 : 500, report);
    }],
  ];

  return async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    try {
      let pathMatched = false;
      for (const [method, pattern, handler] of routes) {
        const m = pattern.exec(url.pathname);
        if (!m) continue;
        pathMatched = true;
        if (method !== req.method) continue;
        return await handler(req, res, url, m);
      }
      throw pathMatched
        ? new AppError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
        : new AppError(404, 'NOT_FOUND', 'Route not found');
    } catch (raw) {
      const err = normalizeError(raw);
      if (err.status >= 500 && err.code !== 'BUSY_RETRY') console.error(`[${process.pid}]`, raw);
      if (!res.headersSent) send(res, err.status, err.toBody(), err.status === 503 ? { 'retry-after': '1' } : {});
      else res.end();
    }
  };
}
