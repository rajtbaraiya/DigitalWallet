import { createHash } from 'node:crypto';
import { AppError } from './errors.js';
import { stmt, withTransaction } from './db.js';

const KEY_PATTERN = /^[A-Za-z0-9_\-:.]{8,128}$/;

export function validateKey(key) {
  if (typeof key !== 'string' || !KEY_PATTERN.test(key)) {
    throw new AppError(
      400,
      'IDEMPOTENCY_KEY_REQUIRED',
      'Send an Idempotency-Key header (8-128 chars of A-Z a-z 0-9 _ - : .), unique per payment attempt',
    );
  }
}

/** JSON with sorted keys, so {a,b} and {b,a} hash the same. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function requestHash(method, path, body) {
  return createHash('sha256').update(`${method} ${path}\n${canonical(body ?? {})}`).digest('hex');
}

/**
 * Execute `operation` at most once per (userId, key).
 *
 * The check, the money movement and the saved response all happen inside ONE database
 * transaction holding the write lock. So:
 *  - a retry after success gets the saved response back (nothing moves again);
 *  - two copies arriving at the same instant are serialized, the second sees the first's record;
 *  - if anything crashes mid-way, nothing is committed and a retry runs the operation fresh.
 *
 * Business rejections (4xx, e.g. insufficient funds) are saved too, so a retry gets the same
 * answer instead of possibly succeeding later. Server errors (5xx) are not saved.
 */
export function runIdempotent(db, { userId, key, hash }, operation) {
  return withTransaction(db, () => {
    const existing = stmt(
      db,
      'SELECT request_hash, status_code, response_body FROM idempotency_keys WHERE user_id = ? AND key = ?',
    ).get(userId, key);

    if (existing) {
      if (existing.request_hash !== hash) {
        throw new AppError(
          422,
          'IDEMPOTENCY_KEY_REUSED',
          'This Idempotency-Key was already used for a different request',
        );
      }
      return { status: existing.status_code, body: JSON.parse(existing.response_body), replayed: true };
    }

    let result;
    db.exec('SAVEPOINT operation');
    try {
      result = operation();
      db.exec('RELEASE operation');
    } catch (err) {
      db.exec('ROLLBACK TO operation');
      db.exec('RELEASE operation');
      if (!(err instanceof AppError) || err.status >= 500) throw err;
      result = { status: err.status, body: err.toBody() };
    }

    stmt(
      db,
      `INSERT INTO idempotency_keys (user_id, key, request_hash, status_code, response_body, transaction_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      userId,
      key,
      hash,
      result.status,
      JSON.stringify(result.body),
      result.body?.transaction?.id ?? null,
      new Date().toISOString(),
    );

    return { ...result, replayed: false };
  });
}
