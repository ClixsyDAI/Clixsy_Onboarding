import { NextRequest, NextResponse } from 'next/server';
import { getSessionByToken, getSessionAnswers, getSessionDrafts, upsertAnswer, upsertDraft, updateSessionStep, recordAuditEvent } from '@/lib/supabase/server';
import { validateStepDataForVersion, getStepsForVersion } from '@/lib/onboarding/flow-version';
import { resolveSessionAccess } from '@/lib/onboarding/session-guard';
import { normaliseSeoTargetingAnswers } from '@/lib/onboarding/gbp-normalise';
import { sourcesForSave } from '@/lib/onboarding/answer-sources';
import { databaseUnavailable, isDatabaseFailure } from '@/lib/supabase/db-failure';

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { token, stepKey, stepIndex, answers, completed, answerSources } = body;

    // Validate required fields
    if (!token || !stepKey || typeof stepIndex !== 'number' || !answers) {
      return NextResponse.json(
        { error: 'Missing required fields: token, stepKey, stepIndex, answers' },
        { status: 400 }
      );
    }

    // Get session by token
    const session = await getSessionByToken(token);

    if (!session) {
      return NextResponse.json(
        { error: 'Session not found' },
        { status: 404 }
      );
    }

    // Stage 7 + Sprint 2 / #4: PIN gate, AM-bypass-aware. resolveSessionAccess
    // ALWAYS blocks a locked session (bypass skips the PIN, not the lock)
    // and waives only needs_pin under a valid x-am-bypass signature.
    // isAmBypass then gates the step_saved audit below — the answer write
    // itself is identical to a client save (AM-entered data is real).
    const access = await resolveSessionAccess(session, request);
    if (access.kind === 'locked') {
      return NextResponse.json(
        { error: 'Session is locked. Contact your Clixsy account manager.' },
        { status: access.lock === 'permanent' ? 423 : 429 }
      );
    }
    if (access.kind === 'needs_pin') {
      return NextResponse.json({ error: 'PIN verification required' }, { status: 401 });
    }
    const isAmBypass = access.isAmBypass;

    // A submitted v2 session can still be edited: its edits are held as
    // drafts (onboarding_answer_drafts) until the client resubmits, so the
    // Workbook never sees half-finished changes. v1 sessions stay closed.
    const isEditAfterSubmit = session.status === 'submitted';
    if (isEditAfterSubmit && session.flow_version !== 'v2') {
      return NextResponse.json(
        { error: 'Session has already been submitted' },
        { status: 400 }
      );
    }
    if (isEditAfterSubmit) {
      const editableKeys = getStepsForVersion(session.flow_version)
        .filter((step) => !step.isReviewStep)
        .map((step) => step.key);
      if (!editableKeys.includes(stepKey)) {
        return NextResponse.json({ error: 'Unknown step' }, { status: 400 });
      }
    }

    // Phase 2 / Fix C: normalise the seo_targeting GBP repeater before
    // validating or persisting — Zod-validate rows, drop blanks, dedupe URLs
    // (collapses utm/?entry noise; opaque goo.gl shortlinks dedupe on the
    // full string), and gate on has_gbp (anything but "yes" → []). Other
    // steps are untouched.
    const effectiveAnswers =
      stepKey === 'seo_targeting' && answers && typeof answers === 'object'
        ? normaliseSeoTargetingAnswers(answers as Record<string, unknown>)
        : answers;

    // Validate step data if marking as completed
    if (completed) {
      const validation = validateStepDataForVersion(session.flow_version || 'v1', stepKey, effectiveAnswers);
      if (!validation.success) {
        return NextResponse.json(
          { error: 'Validation failed', validationErrors: validation.errors },
          { status: 400 }
        );
      }
    }

    if (isEditAfterSubmit) {
      // Never onboarding_answers, status or current_step.
      const [storedRows, existingDrafts] = await Promise.all([getSessionAnswers(session.id, { failOnError: true }), getSessionDrafts(session.id)]);
      const base =
        existingDrafts.find((d) => d.step_key === stepKey)?.base ??
        (storedRows.find((r) => r.step_key === stepKey)?.answers as Record<string, unknown> | undefined) ??
        {};
      const storedSources =
        existingDrafts.find((d) => d.step_key === stepKey)?.answer_sources ??
        storedRows.find((r) => r.step_key === stepKey)?.answer_sources;
      const savedDraft = await upsertDraft(
        session.id,
        stepKey,
        effectiveAnswers,
        base,
        sourcesForSave(storedSources, answerSources, effectiveAnswers, isAmBypass),
      );
      if (!savedDraft) {
        return databaseUnavailable();
      }
      return NextResponse.json({
        success: true,
        currentStep: session.current_step,
        lastSavedAt: new Date().toISOString(),
      });
    }

    // Upsert the answer
    const storedRows = await getSessionAnswers(session.id, { failOnError: true });
    const savedAnswer = await upsertAnswer(
      session.id,
      stepKey,
      effectiveAnswers,
      completed || false,
      'onboarding_save',
      sourcesForSave(storedRows.find((r) => r.step_key === stepKey)?.answer_sources, answerSources, effectiveAnswers, isAmBypass),
    );

    if (!savedAnswer) {
      return databaseUnavailable();
    }

    // Update session current step if completed and moving forward
    let newCurrentStep = session.current_step;
    if (completed && stepIndex >= session.current_step) {
      newCurrentStep = stepIndex + 1;
      const newStatus = session.status === 'draft' ? 'in_progress' : session.status;
      const advanced = await updateSessionStep(session.id, newCurrentStep, newStatus);
      if (!advanced) {
        return databaseUnavailable();
      }
    }

    // Create audit event — suppressed for AM-bypass saves (#4): the
    // data write above is real, but the activity must not register as
    // client engagement.
    //
    // LOG AND CONTINUE. The answers are already persisted, so a lost audit
    // row degrades the workbook's activity view and nothing else; failing the
    // save because its bookkeeping failed would be strictly worse for the
    // client. `recordAuditEvent` never throws and logs its own failure, so
    // the loudness does not depend on this call site.
    if (!isAmBypass) {
      await recordAuditEvent(
        session.id,
        'step_saved',
        {
          stepKey,
          stepIndex,
          completed,
          answersCount: Object.keys(effectiveAnswers).length,
        },
        {
          clientId: session.client_id,
          route: 'POST /api/public/onboarding/save-step',
          succeeded: 'the step answers were persisted and the session step advanced; only the audit row was lost',
        },
      );
    }

    return NextResponse.json({
      success: true,
      currentStep: newCurrentStep,
      lastSavedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Error saving step:', error);
    if (isDatabaseFailure(error)) return databaseUnavailable();
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
