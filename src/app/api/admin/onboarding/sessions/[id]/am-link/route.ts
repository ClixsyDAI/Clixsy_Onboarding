import { NextRequest, NextResponse } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/server';
import { checkBearerToken } from '@/lib/onboarding/bearer-auth';
import { signAmBypass, isValidAmId, ONBOARDING_ADMIN_AM_ID } from '@/lib/onboarding/am-bypass';
import { databaseUnavailable, isDatabaseFailure } from '@/lib/supabase/db-failure';

/**
 * POST /api/admin/onboarding/sessions/[id]/am-link
 *
 * Returns the AM-bypass signature for a session, so the workbook's
 * "View form" button can open the form the way an account manager
 * should see it: no PIN prompt, no welcome wizard, zero tracking
 * rows (E2E finding F3, 2026-06-11 — the workbook button previously
 * opened the plain client link, which hit the PIN gate and burned a
 * tracked open in the very Open History the bypass exists to keep
 * clean).
 *
 * The signature is HMAC-SHA256(secret, "am-bypass.<sessionId>") —
 * see lib/onboarding/am-bypass.ts. Only this deploy holds the
 * secret, which is why the workbook (which reads the shared
 * Supabase directly for the token) cannot build the link itself
 * and must call across.
 *
 * Auth mirrors regenerate-pin: the /api/admin/* proxy gate
 * (cookie-or-bearer) plus this in-handler bearer check as the
 * second layer. The caller is the workbook's
 * /api/onboarding/sessions/[id]/token route, which audits each
 * access on its side (source: "view_form").
 *
 * With a body { email } the signature also covers that staff email
 * (HMAC over "am-bypass.<sessionId>.<email>") and the response carries
 * amId; the link is then /onboarding/<token>?am=<sig>&amid=<email>.
 *
 * Response: { amSignature: string, amId?: string }. The signature is a credential
 * (it waives the PIN for this session) — Cache-Control: no-store,
 * and it must never be sent to clients. It lives exactly as long
 * as the session token it accompanies.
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

  // Optional JSON body { email }: the staff user minting the link. Omitted by
  // callers that predate it, which get the original session-only signature.
  let amId: string | null = null;
  const rawBody = await request.text().catch(() => '');
  if (rawBody.trim()) {
    let email: unknown;
    try {
      email = (JSON.parse(rawBody) as { email?: unknown } | null)?.email;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    if (email !== undefined) {
      if (!isValidAmId(email) || email === ONBOARDING_ADMIN_AM_ID) {
        return NextResponse.json({ error: 'email must be a valid email address' }, { status: 400 });
      }
      amId = email;
    }
  }

  try {
    const { id } = await params;

    // Confirm the session exists before signing — a signature for a
    // nonexistent session is harmless (verify would never match a
    // real request) but a 404 here gives the workbook a clean error
    // instead of a link that silently PIN-gates.
    const supabase = createServiceRoleClient();
    const { data: session, error } = await supabase
      .from('onboarding_sessions')
      .select('id')
      .eq('id', id)
      .maybeSingle();

    if (error) {
      console.error('[am-link] session lookup failed:', error);
      return databaseUnavailable();
    }
    if (!session) {
      return NextResponse.json(
        { error: 'Session not found' },
        { status: 404 }
      );
    }

    return NextResponse.json(
      { amSignature: signAmBypass(id, amId), ...(amId ? { amId } : {}) },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    console.error('[am-link] error:', error);
    if (isDatabaseFailure(error)) return databaseUnavailable();
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
