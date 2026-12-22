import { NextRequest, NextResponse } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/server';
import { databaseUnavailable, isDatabaseFailure, isNoRowError } from '@/lib/supabase/db-failure';
import { adminUnlockUpdate } from '@/lib/onboarding/pin';
import { checkBearerToken } from '@/lib/onboarding/bearer-auth';

/**
 * POST /api/admin/onboarding/sessions/[id]/unlock
 *
 * Clears PIN-failure state on a session WITHOUT rotating the hash.
 * Used when the client got locked out (5+ failed attempts → temporary
 * lockout, or 10+ → permanent) but still knows their PIN and the
 * admin just wants to give them another chance.
 *
 * If you want to ALSO rotate the PIN (lost-PIN case, or suspected
 * brute-force attempt where the attacker may have a guess in flight),
 * use POST .../regenerate-pin instead.
 *
 * Phase 6 PR A: bearer-token gate via
 * SHARED_INTEGRATION_BEARER_TOKEN — see lib/onboarding/bearer-auth.ts.
 * The admin UI's unlock button uses a Server Action wrapper
 * (unlockSessionAction) that bypasses the gate by calling the
 * underlying logic in-process; this route is the cross-repo entry
 * point.
 *
 * Side effects:
 *   - pin_attempts → 0
 *   - pin_lockout_until → null
 *   - pin_locked_at → null
 *   - pin_hash unchanged
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = checkBearerToken(request);
  if (auth.kind === 'deny') {
    return NextResponse.json(
      { error: 'Unauthorized', reason: auth.reason },
      { status: 401 }
    );
  }

  try {
    const { id } = await params;
    const supabase = createServiceRoleClient();

    const { data: existing, error: existingErr } = await supabase
      .from('onboarding_sessions')
      .select('id, pin_hash')
      .eq('id', id)
      .single();

    if (existingErr && !isNoRowError(existingErr)) {
      console.error('PIN unlock lookup error:', existingErr);
      return databaseUnavailable();
    }
    if (!existing) {
      return NextResponse.json(
        { error: 'Session not found' },
        { status: 404 }
      );
    }

    // Edge case: unlock requested on a legacy session that has no
    // PIN configured. There's nothing to clear, but it's also a
    // no-op rather than an error.
    if (existing.pin_hash === null) {
      return NextResponse.json({
        success: true,
        note: 'Session has no PIN configured; nothing to unlock.',
      });
    }

    const update = adminUnlockUpdate();
    const { error: updateErr } = await supabase
      .from('onboarding_sessions')
      .update(update)
      .eq('id', id);

    if (updateErr) {
      console.error('PIN unlock update error:', updateErr);
      return databaseUnavailable();
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Error unlocking session:', error);
    if (isDatabaseFailure(error)) return databaseUnavailable();
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
