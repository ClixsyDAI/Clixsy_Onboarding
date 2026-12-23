import { createServiceRoleClient, recordAuditEvent } from '@/lib/supabase/server';

export type VersionKind = 'submission' | 'access_update';

export const VERSION_ACTOR = {
  client: { actorType: 'client', actor: 'client' },
  am: { actorType: 'am', actor: 'am-link' },
} as const;

export function versionActor(isAmBypass: boolean, amId?: string | null) {
  if (!isAmBypass) return VERSION_ACTOR.client;
  return amId ? { actorType: VERSION_ACTOR.am.actorType, actor: `${VERSION_ACTOR.am.actor}:${amId}` } : VERSION_ACTOR.am;
}

/**
 * Append a row to onboarding_versions through record_onboarding_version
 * (migration 013). Returns the new version number, or null when the function
 * inserted nothing or the call failed.
 *
 * NEVER throws and never blocks the caller: the answers this describes are
 * already saved, so a lost version row degrades the history and nothing else.
 * A failure is logged and written to the session's audit events.
 */
export async function recordOnboardingVersion(args: {
  session: { id: string; client_id: string };
  kind: VersionKind;
  isAmBypass: boolean;
  amId?: string | null;
  route: string;
  note?: string;
}): Promise<number | null> {
  const { session, kind, isAmBypass, amId, route, note } = args;
  const { actorType, actor } = versionActor(isAmBypass, amId);
  let message: string;
  try {
    const { data, error } = await createServiceRoleClient().rpc('record_onboarding_version', {
      p_session_id: session.id,
      p_kind: kind,
      p_actor_type: actorType,
      p_actor: actor,
      p_note: note ?? null,
    });
    if (!error) return typeof data === 'number' ? data : null;
    message = error.message || `HTTP error ${error.code ?? ''}`.trim();
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }
  console.error(
    `[onboarding-version][WRITE-FAILURE] route=${route} session_id=${session.id} kind=${kind} message=${message}`,
  );
  await recordAuditEvent(
    session.id,
    'version_write_failed',
    { kind, message },
    {
      clientId: session.client_id,
      route,
      succeeded: 'the answers were saved; only the version-history row was lost',
    },
  );
  return null;
}
