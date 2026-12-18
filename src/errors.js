/** An error that maps to a well-defined HTTP response. */
export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }

  toBody() {
    const error = { code: this.code, message: this.message };
    if (this.details) error.details = this.details;
    return { error };
  }
}

const SQLITE_BUSY = 5;
const SQLITE_CONSTRAINT = 19;

/** Turn low-level database errors into safe, meaningful API errors. */
export function normalizeError(err) {
  if (err instanceof AppError) return err;
  const primary = typeof err?.errcode === 'number' ? err.errcode & 0xff : undefined;
  if (primary === SQLITE_BUSY) {
    // Nothing was committed. The client can safely retry with the SAME Idempotency-Key.
    return new AppError(503, 'BUSY_RETRY', 'The system is busy, please retry with the same Idempotency-Key');
  }
  if (primary === SQLITE_CONSTRAINT) {
    return new AppError(409, 'CONFLICT', 'The request conflicts with existing data');
  }
  return new AppError(500, 'INTERNAL_ERROR', 'Something went wrong');
}
