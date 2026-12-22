import { NextRequest, NextResponse } from 'next/server';
import {
  getSessionByToken,
  getSessionAnswers,
  getSessionDrafts,
  upsertAnswer,
  deleteDrafts,
  recordAuditEvent,
  createServiceRoleClient,
} from '@/lib/supabase/server';
import { validateStepDataForVersion } from '@/lib/onboarding/flow-version';
import { resolveSessionAccess } from '@/lib/onboarding/session-guard';
import { diffAnswers, type AnswerSet } from '@/lib/onboarding/answer-diff';
import { mergeStepDraft, type FieldConflict } from '@/lib/onboarding/merge-draft';
import { sourcesForResubmit } from '@/lib/onboarding/answer-sources';
import { recordOnboardingVersion } from '@/lib/onboarding/record-version';
import { isTestWorkbookId } from '@/lib/onboarding/test-clients';
import type { VerticalId } from '@/lib/onboarding/steps';
import { DatabaseError, databaseUnavailable, isDatabaseFailure } from '@/lib/supabase/db-failure';

const ROUTE = 'POST /api/public/onboarding/resubmit';

// The answers that name the client in the roster. The vertical is not here:
// it is a column on the session and client rows, not an answer the form
// edits, so a resubmission cannot change it.
const IDENTITY_FIELDS: { field: string; path: string }[] = [
  { field: 'business_name', path: 'business_overview.business_name' },
  { field: 'website_url', path: 'primary_contact.website_url' },
];

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : v == null ? '' : JSON.stringify(v));

/**
 * Resubmit a submitted v2 onboarding form after the client edited it.
 *
 * Copies the held drafts into onboarding_answers, clears them and records a
 * new version. It is deliberately NOT a second submission: it does not touch
 * status, submitted_at or current_step, and it never calls the dashboard
 * bridge or the sheet export, so it creates no client, J-number, Register or
 * New Enquiries write, no client_created emission, no auto-push and nothing in
 * ClickUp or Basecamp. A change to the business name or website is logged for
 * an account manager to review in admin_activity_log; the roster is not
 * changed here.
 */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { token } = body;

    if (!token) {
      return NextResponse.json({ error: 'Token is required' }, { status: 400 });
    }

    const session = await getSessionByToken(token);
    if (!session) {
      return NextResponse.json({ error: 'Session not found' }, { status: 404 });
    }

    const access = await resolveSessionAccess(session, request);
    if (access.kind === 'locked') {
      return NextResponse.json(
        { error: 'Session is locked. Contact your Clixsy account manager.' },
        { status: access.lock === 'permanent' ? 423 : 429 },
      );
    }
    if (access.kind === 'needs_pin') {
      return NextResponse.json({ error: 'PIN verification required' }, { status: 401 });
    }
    const isAmBypass = access.isAmBypass;

    if (session.status !== 'submitted') {
      return NextResponse.json({ error: 'Session has not been submitted yet' }, { status: 400 });
    }
    if (session.flow_version !== 'v2') {
      return NextResponse.json({ error: 'This form cannot be edited after submission' }, { status: 400 });
    }

    const rawVertical = (session as unknown as { vertical?: string | null }).vertical;
    const vertical: VerticalId =
      rawVertical === 'home_services' ? 'home_services' : rawVertical === 'other' ? 'other' : 'law_firm';

    const [rows, drafts] = await Promise.all([getSessionAnswers(session.id, { failOnError: true }), getSessionDrafts(session.id)]);

    for (const draft of drafts) {
      const validation = validateStepDataForVersion('v2', draft.step_key, draft.answers, vertical);
      if (!validation.success) {
        return NextResponse.json(
          {
            error: 'Validation failed',
            stepKey: draft.step_key,
            validationErrors: validation.errors,
          },
          { status: 400 },
        );
      }
    }

    const completedSteps = new Set(rows.filter((r) => r.completed).map((r) => r.step_key));
    drafts.forEach((d) => completedSteps.add(d.step_key));
    const missingSteps = ['primary_contact', 'submit'].filter((step) => !completedSteps.has(step));
    if (missingSteps.length > 0) {
      return NextResponse.json({ error: 'Required steps not completed', missingSteps }, { status: 400 });
    }

    const before: AnswerSet = {};
    rows.forEach((r) => {
      before[r.step_key] = r.answers;
    });
    const after: AnswerSet = { ...before };
    const lastSubmission = await getLastSubmissionSnapshot(session.id);
    const merges = new Map<string, Record<string, unknown>>();
    const conflicts: (FieldConflict & { path: string })[] = [];
    drafts.forEach((d) => {
      const { merged, conflicts: stepConflicts } = mergeStepDraft(
        (before[d.step_key] as Record<string, unknown> | undefined) ?? {},
        d.answers,
        d.base,
        lastSubmission ? ((lastSubmission[d.step_key] as Record<string, unknown> | undefined) ?? {}) : null,
      );
      merges.set(d.step_key, merged);
      after[d.step_key] = merged;
      stepConflicts.forEach((c) => conflicts.push({ ...c, path: `${d.step_key}.${c.field}` }));
    });

    for (const draft of drafts) {
      const mergedAnswers = merges.get(draft.step_key)!;
      const saved = await upsertAnswer(
        session.id,
        draft.step_key,
        mergedAnswers,
        true,
        'onboarding_submit',
        sourcesForResubmit(
          rows.find((r) => r.step_key === draft.step_key)?.answer_sources,
          draft.answer_sources,
          draft.answers,
          mergedAnswers,
        ),
      );
      if (!saved) {
        return databaseUnavailable();
      }
    }
    // Order: copy every draft into the answers, then clear the drafts, then
    // record the version. Each copy is an idempotent upsert of the same merge,
    // so a failure at any step answers 503 and the client's retry re-reads the
    // still-present drafts and converges. The version and audit rows are only
    // written once the drafts are gone, so no version exists for a half-done run.
    const draftsCleared = await deleteDrafts(
      session.id,
      drafts.map((d) => d.step_key),
    );
    if (!draftsCleared) {
      return databaseUnavailable();
    }

    const version = await recordOnboardingVersion({
      session,
      kind: 'submission',
      isAmBypass,
      route: ROUTE,
    });

    const changes = diffAnswers(before, after);
    await recordAuditEvent(
      session.id,
      'session_resubmitted',
      {
        version,
        viaAmBypass: isAmBypass,
        changedFields: changes.map((c) => c.path),
      },
      {
        clientId: session.client_id,
        route: ROUTE,
        succeeded: 'the changes were copied into the answers and the drafts cleared; only the audit row was lost',
      },
    );

    const identityChanges = changes.filter(
      (c) => IDENTITY_FIELDS.some((f) => f.path === c.path) && text(c.before) !== text(c.after),
    );
    if (identityChanges.length > 0) {
      await logIdentityChange(session, version, identityChanges);
    }

    if (conflicts.length > 0) {
      await logFieldConflicts(session, version, conflicts);
    }

    return NextResponse.json({
      success: true,
      version,
      changedFields: changes.map((c) => c.path),
      message: 'Thank you! Your changes have been received.',
    });
  } catch (error) {
    console.error('Error resubmitting session:', error);
    if (isDatabaseFailure(error)) return databaseUnavailable();
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

// The answers as of the client's last submission, or null when there is none.
// A read failure throws: conflict detection must not be skipped silently.
async function getLastSubmissionSnapshot(sessionId: string): Promise<AnswerSet | null> {
  const { data, error } = await createServiceRoleClient()
    .from('onboarding_versions')
    .select('version, snapshot')
    .eq('session_id', sessionId)
    .eq('kind', 'submission')
    .order('version', { ascending: false })
    .limit(1);
  if (error) throw new DatabaseError(`submission snapshot read failed: ${error.code || 'no code'} ${error.message}`);
  if (!data || data.length === 0) return null;
  const latest = [...data].sort((a, b) => Number(b.version) - Number(a.version))[0];
  return (latest.snapshot as AnswerSet | null) ?? null;
}

// One admin_activity_log row so an account manager can review the change.
// Written like the Workbook's own machine paths (no actor). Never fails the
// resubmission: the answers are already saved.
async function logIdentityChange(
  session: { id: string; client_id: string },
  version: number | null,
  identityChanges: { path: string; before: unknown; after: unknown }[],
): Promise<void> {
  try {
    const supabase = createServiceRoleClient();
    const { data: client } = await supabase
      .from('clients')
      .select('workbook_id, client_name')
      .eq('id', session.client_id)
      .maybeSingle();
    const workbookId = (client?.workbook_id as string | null | undefined) ?? null;
    const { error } = await supabase.from('admin_activity_log').insert({
      actor_email: null,
      actor_role: null,
      action: 'onboarding.resubmit_identity_change',
      target_type: 'client',
      target_workbook_id: workbookId,
      target_name: (client?.client_name as string | null | undefined) ?? null,
      result: 'ok',
      correlation_id: null,
      ip_address: null,
      detail: {
        actor: 'onboarding_resubmit',
        session_id: session.id,
        version,
        test: isTestWorkbookId(workbookId),
        note: 'The client changed this after submitting. The roster has not been changed; review it.',
        changes: identityChanges.map((c) => ({
          field: IDENTITY_FIELDS.find((f) => f.path === c.path)?.field ?? c.path,
          path: c.path,
          before: c.before,
          after: c.after,
        })),
      },
    });
    if (error) throw new Error(error.message);
  } catch (err) {
    console.error(
      `[onboarding-resubmit][WRITE-FAILURE] admin_activity_log session_id=${session.id} message=${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

// One admin_activity_log row per resubmission that overwrote a staff edit,
// listing each field both sides changed. Never fails the resubmission.
async function logFieldConflicts(
  session: { id: string; client_id: string },
  version: number | null,
  conflicts: { path: string; base: unknown; staff: unknown; client: unknown }[],
): Promise<void> {
  try {
    const supabase = createServiceRoleClient();
    const { data: client } = await supabase
      .from('clients')
      .select('workbook_id, client_name')
      .eq('id', session.client_id)
      .maybeSingle();
    const workbookId = (client?.workbook_id as string | null | undefined) ?? null;
    const { error } = await supabase.from('admin_activity_log').insert({
      actor_email: null,
      actor_role: null,
      action: 'onboarding.resubmit_field_conflict',
      target_type: 'client',
      target_workbook_id: workbookId,
      target_name: (client?.client_name as string | null | undefined) ?? null,
      result: 'ok',
      correlation_id: null,
      ip_address: null,
      detail: {
        actor: 'onboarding_resubmit',
        session_id: session.id,
        version,
        test: isTestWorkbookId(workbookId),
        note: 'Staff and the client both changed these fields. The client resubmitted, so the client value was kept; review it.',
        fields: conflicts.map((c) => ({ path: c.path, base: c.base, staff: c.staff, client: c.client })),
      },
    });
    if (error) throw new Error(error.message);
  } catch (err) {
    console.error(
      `[onboarding-resubmit][WRITE-FAILURE] admin_activity_log session_id=${session.id} message=${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}
