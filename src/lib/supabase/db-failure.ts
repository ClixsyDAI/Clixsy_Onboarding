import { NextResponse } from 'next/server';

export const DATABASE_UNAVAILABLE_CODE = 'database_unavailable';
export const RETRY_AFTER_SECONDS = 5;
export const DATABASE_UNAVAILABLE_MESSAGE = 'Service temporarily unavailable. Please try again in a moment.';

export class DatabaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DatabaseError';
  }
}

const DATABASE_ERROR_NAMES = new Set([
  'DatabaseError',
  'PostgrestError',
  'DeadlineExceededError',
  'AuditWriteError',
]);

/**
 * True when `err` is a failure of the database or the path to it: a PostgREST
 * error object, a connection failure, a deadline, a lost audit write or a
 * missing Supabase configuration. Anything else (bad input, a bug) is not.
 */
export function isDatabaseFailure(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; message?: unknown; code?: unknown };
  if (typeof e.name === 'string' && DATABASE_ERROR_NAMES.has(e.name)) return true;
  const message = typeof e.message === 'string' ? e.message : '';
  if (e.name === 'TypeError' && /fetch failed/i.test(message)) return true;
  if (message === 'Missing Supabase environment variables') return true;
  return typeof e.code === 'string' && typeof e.message === 'string' && 'details' in e && 'hint' in e;
}

/** True when a Supabase `.single()` error only means "no row matched". */
export function isNoRowError(error: { code?: string } | null | undefined): boolean {
  return error?.code === 'PGRST116';
}

/** The one 503 response builder: any body shape, always with the retry hint. */
export function databaseUnavailableWithBody(body: Record<string, unknown>): NextResponse {
  return NextResponse.json(body, { status: 503, headers: { 'Retry-After': String(RETRY_AFTER_SECONDS) } });
}

/** The one 503 every route answers with when the database cannot be used. */
export function databaseUnavailable(
  code: string = DATABASE_UNAVAILABLE_CODE,
  message: string = 'Service temporarily unavailable',
): NextResponse {
  return databaseUnavailableWithBody({ error: message, code });
}
