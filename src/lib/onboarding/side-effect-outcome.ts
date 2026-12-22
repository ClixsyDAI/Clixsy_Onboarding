import { isDatabaseFailure } from '@/lib/supabase/db-failure';

/** What a post-submit side effect actually did. */
export type SideEffectOutcome =
  | { status: 'ok' }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; cause: 'database' | 'upstream'; error: string };

export function failedOutcome(cause: 'database' | 'upstream', error: string): SideEffectOutcome {
  return { status: 'failed', cause, error };
}

export function thrownOutcome(err: unknown): SideEffectOutcome {
  return failedOutcome(isDatabaseFailure(err) ? 'database' : 'upstream', err instanceof Error ? err.message : String(err));
}
