'use client';

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { getStepsForVersion, validateStepDataForVersion, getMissingRequiredFieldsForVersion } from '@/lib/onboarding/flow-version';
import type { VerticalId } from '@/lib/onboarding/steps';
import StepRenderer from './StepRenderer';
import StepTransition from './StepTransition';
import AccessChecklistStep from './AccessChecklistStep';
import WebsiteSnapshot from './WebsiteSnapshot';
import WelcomeModal from './WelcomeModal';
import WelcomeAccessWizard from './WelcomeAccessWizard';
import AnalyzePanel, { type AnalyzeState } from './AnalyzePanel';
import { SCAN_CONNECTION_MESSAGE as ANALYZE_CONNECTION_MESSAGE } from '@/lib/siteIntelligence/scan-errors';
import { clampInitialStep } from '@/lib/onboarding/wizard-state';
import { stableStringify } from '@/lib/onboarding/answer-diff';
import { sentAnswerSources } from '@/lib/onboarding/prefill-confirm';
import { visibleErrors, errorsAfterBlur } from '@/lib/onboarding/field-feedback';
import ThankYou from './ThankYou';
import { getTransitionMessage, getWelcomeMessage } from '@/lib/onboarding/transition-messages';
import type { TransitionMessage } from '@/lib/onboarding/transition-messages';

const CLIXSY_LOGO_URL = 'https://res.cloudinary.com/dovgh19xr/image/upload/v1766427227/new_logo_nvrux0.svg';

interface SiteIntelligenceData {
  prefill_map?: Record<string, {
    suggested_value: unknown;
    confidence: number;
    policy: 'autofill' | 'suggest_only' | 'no_prefill';
    evidence: { source_url: string; excerpt: string }[];
  }>;
  question_overrides?: Record<string, {
    label_override: string;
    help_override?: string;
    ui_pattern: 'confirmation' | 'default';
    original_label: string;
  }>;
  branding?: {
    screenshot_url?: string;
    logo_url?: string;
    colors?: string[];
    fonts?: string[];
  };
  insights?: {
    brand_name?: string;
    business_summary?: string;
    primary_services?: { name: string; confidence: number }[];
    secondary_services?: { name: string; confidence: number }[];
    primary_locations?: { name: string; type: string; confidence: number }[];
    secondary_locations?: { name: string; type: string; confidence: number }[];
    contact_public?: { phone?: string; email?: string; address?: string };
    social_links?: { platform: string; url: string }[];
    key_pages?: { url: string; title: string; reason: string }[];
  };
}

interface WizardProps {
  token: string;
  initialStep: number;
  initialAnswers: Record<string, { answers: Record<string, unknown>; completed: boolean }>;
  sessionStatus: 'draft' | 'in_progress' | 'submitted';
  flowVersion?: 'v1' | 'v2';
  clientName?: string;
  contactName?: string;
  /**
   * Stage 7 / P3+P4: when true, the first-login welcome modal has
   * already been dismissed for this session. Gates BOTH the modal
   * itself (only fires once per session, server-tracked) AND the
   * P4 returning-user greeting (which uses the company name and
   * only surfaces from the second login onward).
   */
  welcomeWizardSeen?: boolean;
  /**
   * Stage 8 / S12.2: rendered in the rebuilt thank-you screen copy.
   * Pulled from `onboarding_sessions.account_manager` (set during admin
   * Create — Stage 1 / P1). Null on legacy rows; ThankYou falls back to
   * "your account manager" in that case.
   */
  accountManager?: string | null;
  /**
   * Stage 9 / home-services PR: drives Step 7 branching and per-vertical
   * copy. Defaults to 'law_firm' for backwards compat — every existing
   * session row was law_firm by virtue of the migration 005 default.
   */
  vertical?: VerticalId;
  siteIntelligence?: SiteIntelligenceData | null;
  /**
   * Sprint 2 / #4: true when the session was opened through a verified
   * AM-bypass link. Suppresses the welcome modal/wizard (an AM preparing
   * the form must not consume the client's first-time UX) and causes
   * mutating calls to attach the bypass header. Server routes re-verify
   * the signature on every request — this prop is presentation-only.
   */
  isAmBypass?: boolean;
  /** The raw bypass signature from the URL, sent as the x-am-bypass header. */
  amToken?: string | null;
  /** The AM identity from the URL's amid param, sent as the x-am-id header. */
  amId?: string | null;
  /**
   * Auto-prefill resume: a site-intelligence scan linked to this session
   * that was still in-flight (queued/running) or had failed at load time.
   * Set when the GHL webhook kicked off the scan and the client/AM opened
   * the form before it finished. The wizard resumes polling it (so the
   * prefill lands without a manual click) or shows the retry affordance
   * (failed). Null when there's no scan, or a completed one (whose data
   * arrives via `siteIntelligence`).
   */
  pendingSiteIntelligence?: {
    recordId: string;
    status: string;
    error: string | null;
  } | null;
  /**
   * Edit after submission: a submitted v2 session reopened with
   * ?view=edit. Every step is reachable, edits are held as drafts (never
   * the saved answers) and the last step's button resubmits them.
   */
  editMode?: boolean;
  /** Saved answers that match the scan's suggestion and have no recorded source, by step. */
  pendingConfirm?: Record<string, string[]>;
}

const SAVE_OFFLINE_MESSAGE = "Couldn't save. Check your connection and try again.";

export default function Wizard({
  token,
  initialStep,
  initialAnswers,
  sessionStatus,
  flowVersion = 'v1',
  clientName = '',
  contactName = '',
  welcomeWizardSeen = true,
  accountManager = null,
  vertical = 'law_firm',
  siteIntelligence: initialSiteIntelligence = null,
  isAmBypass = false,
  amToken = null,
  amId = null,
  pendingSiteIntelligence = null,
  editMode = false,
  pendingConfirm,
}: WizardProps) {
  // Phase 3 followup: siteIntelligence is now a state value, not just a
  // prop. Initial value comes from the server-side load (admin-flow
  // sessions where the AM ran analyze on /new). Updates happen client-
  // side when the public-wizard analyze flow completes — see triggerAnalyze
  // / pollAnalyzeStatus below. The existing prefill useEffect (further
  // down) depends on this state, so a successful client-side analyze
  // applies its prefill_map to empty fields in-place.
  const [siteIntelligence, setSiteIntelligence] = useState(initialSiteIntelligence);
  const steps = useMemo(() => getStepsForVersion(flowVersion), [flowVersion]);
  // Defensive clamp against an out-of-bounds session.current_step (the
  // goarco production smoke surfaced this — `steps[12]` is undefined
  // when a 12-step session has current_step=12, which the submit
  // handler sets on submit and an admin-driven rollback could leave
  // behind). Pure helper in src/lib/onboarding/wizard-state.ts.
  const [currentStepIndex, setCurrentStepIndex] = useState(() =>
    clampInitialStep(initialStep, steps.length)
  );
  const [answers, setAnswers] = useState<Record<string, Record<string, unknown>>>(() => {
    const initial: Record<string, Record<string, unknown>> = {};
    Object.entries(initialAnswers).forEach(([key, value]) => {
      initial[key] = value.answers;
    });
    return initial;
  });
  const [completedStepsState, setCompletedStepsState] = useState<string[]>(() => {
    return Object.entries(initialAnswers)
      .filter(([, value]) => value.completed)
      .map(([key]) => key);
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  // Which fields the client has used on this step, and whether they have
  // pressed Next/Submit. Errors only show for used fields until then.
  const [touchedFields, setTouchedFields] = useState<Record<string, boolean>>({});
  const [attempted, setAttempted] = useState(false);
  const [savingKeys, setSavingKeys] = useState<string[]>([]);
  const [exiting, setExiting] = useState(false);
  const outstandingRef = useRef<Set<Promise<boolean>>>(new Set());
  const saveQueueRef = useRef<Record<string, Promise<boolean>>>({});
  const unseenSaveErrorRef = useRef<string | null>(null);
  const saveErrorStepRef = useRef<string | null>(null);
  const [exitFailed, setExitFailed] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [showSnapshot, setShowSnapshot] = useState(!!siteIntelligence?.insights);
  // What the server already holds for each step (saved answers with drafts over
  // them), so edit mode saves a draft only for a step the client changed.
  const persistedRef = useRef<Record<string, string>>(
    Object.fromEntries(Object.entries(initialAnswers).map(([key, value]) => [key, stableStringify(value.answers)])),
  );
  const [changesReceived, setChangesReceived] = useState(false);
  // Save only on client intent: a step is dirty once the client changes one of
  // its fields; effects that fill state (scan prefill, seeds, copies) never set it.
  const dirtyStepsRef = useRef<Set<string>>(new Set());
  const typedFieldsRef = useRef<Record<string, Set<string>>>({});
  // Values the scan filled in that the client has not edited or saved yet.
  const suggestedRef = useRef<Record<string, Set<string>>>({});
  // Saved answers that match the scan's suggestion and have no recorded source;
  // an explicit save of their step confirms them.
  const pendingConfirmRef = useRef<Record<string, Set<string>>>(
    Object.fromEntries(Object.entries(pendingConfirm ?? {}).map(([step, fields]) => [step, new Set(fields)])),
  );
  const [, setSuggestedVersion] = useState(0);

  // -----------------------------------------------------------
  // Phase 3 followup: client-side analyze state machine.
  // -----------------------------------------------------------
  // Used by the AnalyzePanel rendered above the step-1 form card.
  // States: idle → analyzing → completed | failed | timed_out.
  // 'completed' is also the initial state when the session already
  // has a linked completed analysis (admin-flow sessions).
  const [analyzeState, setAnalyzeState] = useState<AnalyzeState>(
    initialSiteIntelligence?.prefill_map ? 'completed' : 'idle',
  );
  const [analyzeError, setAnalyzeError] = useState<string | null>(null);
  // Bug #2 fix: the recordId for the current analyze cycle is held
  // in a closure (triggerAnalyze → pollAnalyzeStatus param) — not
  // component state. The status endpoint reads THAT record directly
  // rather than session.site_intelligence_id (which only updates
  // after a successful analyze completes). On re-analyze, any
  // in-flight poll from the prior cycle gets cancelled via
  // analyzePollTimerRef before the new cycle starts, so there's
  // never more than one poll loop running at a time.
  const analyzeStartedAtRef = useRef<number>(0);
  const analyzePollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ANALYZE_TIMEOUT_MS = 90_000;
  const ANALYZE_POLL_INTERVAL_MS = 2500;

  // Cancel any pending poll on unmount.
  useEffect(() => () => {
    if (analyzePollTimerRef.current) clearTimeout(analyzePollTimerRef.current);
  }, []);

  // Defensive read: pre-existing sessions may have website_url stored
  // under the OLD step key (business_basics for v1, business_overview
  // for v2). Copy it into primary_contact.website_url on mount so the
  // step-1 field surfaces it. Only runs once and only fills empty.
  useEffect(() => {
    setAnswers(prev => {
      const pcExisting = (prev['primary_contact']?.website_url ?? '') as string;
      if (pcExisting.trim()) return prev;
      const fallback =
        (prev['business_basics']?.website_url as string | undefined) ??
        (prev['business_overview']?.website_url as string | undefined) ??
        '';
      if (!fallback.trim()) return prev;
      return {
        ...prev,
        primary_contact: {
          ...(prev['primary_contact'] ?? {}),
          website_url: fallback,
        },
      };
    });
  }, []); // run once on mount

  // Step transition state
  const [transitioning, setTransitioning] = useState(false);
  const [contentVisible, setContentVisible] = useState(false); // start hidden for welcome
  const [transitionMessage, setTransitionMessage] = useState<TransitionMessage | null>(null);
  const pendingStepRef = useRef<number | null>(null);
  const pendingSubmitRef = useRef(false);
  const [savedKey, setSavedKey] = useState<string | null>(null);
  const viewedStepKeyRef = useRef<string | undefined>(undefined);
  const [hasExited, setHasExited] = useState(false);
  const [isSubmitted, setIsSubmitted] = useState(sessionStatus === 'submitted' && !editMode);
  const [showWelcome, setShowWelcome] = useState(true);

  // G2: click guard against icon-nav races. `isNavigating` covers the brief
  // window between click → render → background save settle so the form card
  // shows a skeleton instead of a "white card flash" and so back-to-back
  // clicks can't race their save-promises to overwrite `currentStepIndex`.
  // `lastNavClickRef` is a 150ms hard floor on click rate, matching the
  // operator's latency target.
  const [isNavigating, setIsNavigating] = useState(false);
  /** Field to focus after the next step swap, set by the summary. */
  const focusFieldRef = useRef<string | null>(null);
  const lastNavClickRef = useRef(0);

  // Scroll navigation state
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(true);

  const currentStep = steps[currentStepIndex];
  const isSaving = savingKeys.includes(currentStep?.key);
  const stepAnswers = answers[currentStep?.key] || {};
  const suggestedFields = new Set(suggestedRef.current[currentStep?.key] ?? []);

  // Derive personalized names for interstitial messages
  const contactFirstName = useMemo(() => {
    // Prefer the name from answers if filled in, otherwise use session data
    const fromAnswers = answers['primary_contact']?.main_contact_name as string | undefined;
    const name = fromAnswers || contactName || '';
    return name.split(' ')[0] || '';
  }, [answers, contactName]);

  const businessName = useMemo(() => {
    // V1 uses business_basics, V2 uses business_overview
    const fromV1 = answers['business_basics']?.business_name as string | undefined;
    const fromV2 = answers['business_overview']?.business_name as string | undefined;
    return fromV1 || fromV2 || clientName || '';
  }, [answers, clientName]);

  // Apply site intelligence prefill — runs on mount AND any time
  // siteIntelligence state updates (e.g. when the client-side analyze
  // flow completes mid-session). Idempotent: only fills empty fields,
  // so re-runs on the same data don't disturb anything the client has
  // already typed and re-runs on FRESH data only fill what's still empty.
  useEffect(() => {
    if (!siteIntelligence?.prefill_map) return;
    const prefillMap = siteIntelligence.prefill_map;

    setAnswers(prev => {
      const updated = { ...prev };
      // Track whether the scan autofilled any brand color so we can also
      // seed knows_brand_colors='no' (i.e. "pull from website") below —
      // the operator wants the radio defaulted ON when the scan found
      // colors, so the user opts OUT of using them rather than opts IN.
      let brandColorAutofilled = false;
      for (const [fieldKey, entry] of Object.entries(prefillMap)) {
        if (entry.policy !== 'autofill') continue;

        // Find which step this field belongs to
        for (const step of steps) {
          const field = step.fields.find(f => f.name === fieldKey);
          if (!field) continue;

          const stepKey = step.key;
          const currentValue = updated[stepKey]?.[fieldKey];

          // Only prefill if the field is currently empty
          const isEmpty = currentValue === undefined || currentValue === null || currentValue === '' ||
            (Array.isArray(currentValue) && currentValue.length === 0);

          if (isEmpty) {
            updated[stepKey] = {
              ...updated[stepKey],
              [fieldKey]: entry.suggested_value,
            };
            (suggestedRef.current[stepKey] ??= new Set()).add(fieldKey);
            typedFieldsRef.current[stepKey]?.delete(fieldKey);
            if (fieldKey === 'primary_color' || fieldKey === 'secondary_color') {
              brandColorAutofilled = true;
            }
          }
          break;
        }
      }
      // Seed knows_brand_colors='no' in whichever step owns it when the
      // scan delivered colors and the user hasn't picked a value yet.
      // Idempotent against re-runs: only writes when currently empty.
      if (brandColorAutofilled) {
        for (const step of steps) {
          const owns = step.fields.some(f => f.name === 'knows_brand_colors');
          if (!owns) continue;
          const current = updated[step.key]?.knows_brand_colors;
          if (current === undefined || current === null || current === '') {
            updated[step.key] = {
              ...updated[step.key],
              knows_brand_colors: 'no',
            };
            (suggestedRef.current[step.key] ??= new Set()).add('knows_brand_colors');
          }
          break;
        }
      }
      return updated;
    });
    setSuggestedVersion((v) => v + 1);
  }, [siteIntelligence, steps]);

  // -----------------------------------------------------------
  // Phase 3 followup: analyze trigger + status polling.
  // -----------------------------------------------------------
  const pollAnalyzeStatus = useCallback((recordId: string) => {
    const tick = async () => {
      if (Date.now() - analyzeStartedAtRef.current > ANALYZE_TIMEOUT_MS) {
        setAnalyzeState('timed_out');
        return;
      }
      try {
        const res = await fetch('/api/public/site-intelligence/status', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            // Sprint 2 / #4: bypass signature so the AM's poll isn't
            // PIN-gated (server re-verifies).
            ...(isAmBypass && amToken ? { 'x-am-bypass': amToken, ...(amId ? { 'x-am-id': amId } : {}) } : {}),
          },
          // Pass recordId on every tick so the endpoint reads the
          // analysis we triggered, not whatever's currently linked
          // to the session (which may be a stale prior record).
          body: JSON.stringify({ token, recordId }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
          setAnalyzeState('failed');
          setAnalyzeError(body.error ?? ANALYZE_CONNECTION_MESSAGE);
          return;
        }
        if (body.status === 'completed') {
          // Replace siteIntelligence with the fresh polled data — the
          // existing prefill useEffect will pick it up and apply
          // prefill_map to any still-empty fields.
          setSiteIntelligence(body);
          setAnalyzeState('completed');
          // Surface the WebsiteSnapshot panel below the form for
          // sessions whose initial mount had no insights (it would
          // otherwise stay hidden because of its initial-state default).
          if (body.insights) setShowSnapshot(true);
          return;
        }
        if (body.status === 'failed') {
          setAnalyzeState('failed');
          setAnalyzeError(body.error ?? ANALYZE_CONNECTION_MESSAGE);
          return;
        }
        analyzePollTimerRef.current = setTimeout(tick, ANALYZE_POLL_INTERVAL_MS);
      } catch {
        setAnalyzeState('failed');
        setAnalyzeError(ANALYZE_CONNECTION_MESSAGE);
      }
    };
    tick();
  }, [token, isAmBypass, amToken, amId]);

  const triggerAnalyze = useCallback(async () => {
    const url = ((answers['primary_contact']?.website_url as string | undefined) ?? '').trim();
    if (!url) return;
    // Cancel any in-flight poll from a prior analyze cycle so we
    // don't have two poll loops running concurrently with different
    // recordIds racing each other to setAnalyzeState.
    if (analyzePollTimerRef.current) {
      clearTimeout(analyzePollTimerRef.current);
      analyzePollTimerRef.current = null;
    }
    setAnalyzeState('analyzing');
    setAnalyzeError(null);
    analyzeStartedAtRef.current = Date.now();
    try {
      const res = await fetch('/api/public/site-intelligence/analyze', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          // Sprint 2 / #4: bypass signature so an AM can run the scan
          // that pre-fills the form (server re-verifies; audit suppressed).
          ...(isAmBypass && amToken ? { 'x-am-bypass': amToken, ...(amId ? { 'x-am-id': amId } : {}) } : {}),
        },
        body: JSON.stringify({ token, websiteUrl: url }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setAnalyzeState('failed');
        setAnalyzeError(body.error ?? ANALYZE_CONNECTION_MESSAGE);
        return;
      }
      // Capture the recordId for THIS analysis cycle. The closure
      // carries it through the poll loop. On re-analyze, the
      // analyzePollTimerRef cancellation at the top of triggerAnalyze
      // tears down any prior poll loop so we never have two
      // concurrent loops reading stale ids.
      const newRecordId: string | undefined = typeof body.recordId === 'string' ? body.recordId : undefined;
      if (!newRecordId) {
        setAnalyzeState('failed');
        setAnalyzeError(ANALYZE_CONNECTION_MESSAGE);
        return;
      }
      // Server may return reused=true (cache hit) with status=completed —
      // either way, kick off the poll loop which will read terminal
      // state on the first tick.
      pollAnalyzeStatus(newRecordId);
    } catch {
      setAnalyzeState('failed');
      setAnalyzeError(ANALYZE_CONNECTION_MESSAGE);
    }
  }, [answers, token, pollAnalyzeStatus, isAmBypass, amToken, amId]);

  const skipAnalyze = useCallback(() => {
    if (analyzePollTimerRef.current) {
      clearTimeout(analyzePollTimerRef.current);
      analyzePollTimerRef.current = null;
    }
    setAnalyzeState('idle');
    setAnalyzeError(null);
  }, []);

  // When the client edits the URL after a completed analysis, reset
  // analyzeState back to idle so the "Analyze my site" button re-appears
  // (re-analyze flow). We watch the answers map's primary_contact entry.
  const lastSeenUrlRef = useRef<string>('');
  useEffect(() => {
    const url = ((answers['primary_contact']?.website_url as string | undefined) ?? '').trim();
    if (analyzeState === 'completed' && lastSeenUrlRef.current && url && url !== lastSeenUrlRef.current) {
      setAnalyzeState('idle');
      setAnalyzeError(null);
      // Cancel any pending poll from the prior cycle. The next
      // triggerAnalyze will start its own loop with the new recordId.
      if (analyzePollTimerRef.current) {
        clearTimeout(analyzePollTimerRef.current);
        analyzePollTimerRef.current = null;
      }
    }
    if (analyzeState === 'completed' && !lastSeenUrlRef.current) {
      lastSeenUrlRef.current = url;
    }
    if (analyzeState !== 'completed') {
      lastSeenUrlRef.current = url;
    }
  }, [answers, analyzeState]);

  // Auto-prefill resume (#1, automatic path): if a scan linked to this
  // session was still in-flight when the page loaded — e.g. the GHL
  // webhook kicked it off and the client/AM opened the form before it
  // finished — resume polling so the prefill applies the moment it lands,
  // instead of showing the idle "Analyze my site" button. A linked-but-
  // FAILED scan surfaces the retry affordance with its error.
  //
  // Runs once: the ref guard makes React's dev double-invoke (and the
  // analyzeState dep below) idempotent so we never start two poll loops.
  // Only acts from the 'idle' initial state — a session that loaded with
  // a completed analysis starts in 'completed' and is left untouched.
  const resumeAttemptedRef = useRef(false);
  useEffect(() => {
    if (resumeAttemptedRef.current) return;
    if (!pendingSiteIntelligence) return;
    if (analyzeState !== 'idle') return;
    resumeAttemptedRef.current = true;

    const { recordId, status, error } = pendingSiteIntelligence;
    if (status === 'queued' || status === 'running') {
      setAnalyzeState('analyzing');
      setAnalyzeError(null);
      // Reset the client-side timeout window to "now" — the 90s budget is
      // for how long WE poll, not how long the scan has already run. If a
      // deep site outlives it, the panel's timed_out → Retry re-enters
      // analyze, which dedups onto this same in-flight record (no new
      // scan) and resumes polling.
      analyzeStartedAtRef.current = Date.now();
      pollAnalyzeStatus(recordId);
    } else if (status === 'failed') {
      setAnalyzeState('failed');
      setAnalyzeError(error ?? ANALYZE_CONNECTION_MESSAGE);
    }
  }, [pendingSiteIntelligence, analyzeState, pollAnalyzeStatus]);

  // P4 (Stage 7): once the P3 modal has been dismissed, every subsequent
  // visit is a "returning" visit by definition. The previous heuristic
  // (initialStep > 0 || initialAnswers.length > 0) failed for users who
  // dismissed the modal but quit before filling anything in. The flag is
  // the right signal.
  const isReturning = useMemo(() => {
    if (welcomeWizardSeen) return true;
    return initialStep > 0 || Object.keys(initialAnswers).length > 0;
  }, [welcomeWizardSeen, initialStep, initialAnswers]);

  // P3 (Stage 7): first-login welcome wizard modal. Two-step popover
  // that replaces the green interstitial on the very first PIN-authed
  // session load. Gated on welcomeWizardSeen (server-tracked) so it
  // truly only ever fires once per session — surviving cleared cookies.
  // Local `welcomeModalOpen` lets the user dismiss within this render
  // before the server flag round-trip completes.
  // Sprint 2 / #4: !isAmBypass — the welcome experience belongs to the
  // client; an AM opening via bypass link must neither see it nor (via
  // the dismiss round-trip) consume it. Second layer: the
  // mark-welcome-seen endpoint independently no-ops on a bypass header.
  const [welcomeModalOpen, setWelcomeModalOpen] = useState(
    !welcomeWizardSeen && sessionStatus !== 'submitted' && !isAmBypass,
  );
  const showP3Modal = welcomeModalOpen;

  // Sprint 2 / #3: finish handler for the v2 WelcomeAccessWizard. The
  // wizard's two status selections are REAL form data — merged into the
  // access_checklist step (local state + persisted via save-step,
  // completed=false so the step still needs a real visit) — then the
  // welcome flag flips server-side and the wizard closes. Persistence
  // failures are logged but never trap the user in the modal: the next
  // load re-fires the wizard (flag unset), which is the right recovery.
  const handleWelcomeWizardFinish = async (statuses: {
    wordpress_access_status: string;
    gsc_access_status: string;
  }) => {
    const stepKey = 'access_checklist';
    const stepIndex = steps.findIndex((s) => s.key === stepKey);
    // Use the functional updater's prev, not the closure's `answers`, so
    // any access_checklist write between this render and the click (e.g.
    // a late site-intelligence prefill) isn't clobbered.
    setAnswers((prev) => ({ ...prev, [stepKey]: { ...(prev[stepKey] ?? {}), ...statuses } }));
    const merged = { ...(answers[stepKey] ?? {}), ...statuses };
    try {
      // The two urgent-access statuses are the whole point of the wizard.
      // Only flip the one-shot welcome flag once they're durably saved —
      // otherwise a transient save failure would silently drop the
      // answers AND suppress the wizard on the next load. On save failure
      // we close the wizard for this visit but leave the flag unset, so
      // the next load re-fires it (the intended recovery).
      let saved = true;
      if (stepIndex >= 0) {
        const resp = await fetch('/api/public/onboarding/save-step', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            token,
            stepKey,
            stepIndex,
            answers: merged,
            completed: false,
            answerSources: { wordpress_access_status: 'typed', gsc_access_status: 'typed' },
          }),
        });
        if (!resp.ok) {
          saved = false;
          console.error('welcome wizard save-step failed', await resp.text().catch(() => ''));
        }
      }
      if (saved) {
        const seen = await fetch('/api/public/onboarding/mark-welcome-seen', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token }),
        });
        if (!seen.ok) {
          console.error('mark-welcome-seen failed', await seen.text().catch(() => ''));
        }
      }
    } catch (err) {
      console.error('welcome wizard finish error', err);
    } finally {
      setWelcomeModalOpen(false);
    }
  };

  useEffect(() => {
    // If we're going to show the P3 modal, skip the legacy green
    // interstitial entirely (it would just play behind the modal).
    if (showP3Modal || isAmBypass) {
      // Sprint 2 / #4: under AM bypass, suppress BOTH the welcome wizard
      // (gated above via showP3Modal) AND this legacy first-load greeting
      // interstitial. Without this, a bypass open with the wizard
      // suppressed falls through to getWelcomeMessage() and plays a
      // full-screen "Hey {client}!" overlay at the AM — exactly the
      // popup the matrix says must never render under bypass.
      setContentVisible(true);
      setShowWelcome(false);
      return;
    }

    if (!showWelcome || isSubmitted || editMode) {
      setContentVisible(true);
      return;
    }

    // P4 (Stage 7): use the CLIENT COMPANY NAME, not the personal
    // contact's first name. Only fires when welcomeWizardSeen=true
    // (the P3 modal handled the first login). The fallback to
    // contact first name preserves a sensible greeting for legacy
    // sessions where clientName isn't populated.
    const greetingName = clientName || (contactName ? contactName.split(' ')[0] : '');
    const welcomeMsg = getWelcomeMessage(greetingName, isReturning);
    setTransitionMessage(welcomeMsg);
    setTransitioning(true);

    // Welcome will auto-dismiss via handleTransitionDone
  }, []); // Only run on mount

  // Calculate missing required fields
  const missingFields = useMemo(() => {
    return getMissingRequiredFieldsForVersion(flowVersion, answers, vertical);
  }, [answers, flowVersion, vertical]);

  // Check if all required fields are complete (for blocking submission)
  const canSubmit = missingFields.length === 0;

  // Group missing fields by step
  const missingFieldsByStep = useMemo(() => {
    const grouped: Record<string, { stepTitle: string; stepIndex: number; fields: { fieldName: string; fieldLabel: string }[] }> = {};
    missingFields.forEach((field) => {
      if (!grouped[field.stepKey]) {
        grouped[field.stepKey] = {
          stepTitle: field.stepTitle,
          stepIndex: field.stepIndex,
          fields: [],
        };
      }
      grouped[field.stepKey].fields.push({
        fieldName: field.fieldName,
        fieldLabel: field.fieldLabel,
      });
    });
    return grouped;
  }, [missingFields]);

  // Handle field change
  const handleFieldChange = useCallback((name: string, value: unknown) => {
    const stepKey = currentStep.key;
    dirtyStepsRef.current.add(stepKey);
    (typedFieldsRef.current[stepKey] ??= new Set()).add(name);
    if (suggestedRef.current[stepKey]?.delete(name)) setSuggestedVersion((v) => v + 1);
    setAnswers((prev) => ({
      ...prev,
      [currentStep.key]: {
        ...prev[currentStep.key],
        [name]: value,
      },
    }));
    // Clear error for this field
    setErrors((prev) => {
      const newErrors = { ...prev };
      delete newErrors[name];
      return newErrors;
    });
    setSaveError(null);
  }, [currentStep?.key]);

  // A new step starts with nothing used and nothing attempted.
  useEffect(() => {
    setTouchedFields({});
    setAttempted(false);
    setSavedKey(null);
    setExitFailed(false);
    viewedStepKeyRef.current = steps[currentStepIndex]?.key;
  }, [currentStepIndex]);

  // The client has left a field: mark it used and show its own validation
  // result (and only its own; the rest wait for Next).
  const handleFieldBlur = (name: string) => {
    setTouchedFields((prev) => (prev[name] ? prev : { ...prev, [name]: true }));
    if (currentStep.isReviewStep) return;
    const validation = validateStepDataForVersion(flowVersion, currentStep.key, stepAnswers, vertical);
    setErrors((prev) => errorsAfterBlur(prev, name, validation.success ? undefined : validation.errors));
  };

  // Save step to server
  // `explicit` is true when the client pressed Next, Save or Submit: that accepts
  // the scan's suggestions on the step. A save caused by a field change or by
  // leaving the step saves only what the client has not left as a suggestion.
  // Saves of one step run one after another, so the newest values always land last.
  const saveStep = (completed: boolean, explicit = false, key = currentStep.key): Promise<boolean> => {
    setSavingKeys((keys) => [...keys, key]);
    const p = (saveQueueRef.current[key] ?? Promise.resolve(true)).then(() => runSaveStep(key, completed, explicit));
    saveQueueRef.current[key] = p;
    outstandingRef.current.add(p);
    void p.finally(() => {
      outstandingRef.current.delete(p);
      if (saveQueueRef.current[key] === p) delete saveQueueRef.current[key];
      setSavingKeys((keys) => {
        const at = keys.indexOf(key);
        return at < 0 ? keys : [...keys.slice(0, at), ...keys.slice(at + 1)];
      });
    });
    return p;
  };

  const runSaveStep = async (savedKey: string, completed: boolean, explicit: boolean): Promise<boolean> => {
    const stepAnswers = answers[savedKey] || {};
    const suggested = suggestedRef.current[savedKey];
    const savedAnswers =
      explicit || !suggested?.size
        ? stepAnswers
        : Object.fromEntries(Object.entries(stepAnswers).filter(([field]) => !suggested.has(field)));
    const savedJson = stableStringify(savedAnswers);
    const pending = pendingConfirmRef.current[savedKey];
    if (editMode && persistedRef.current[savedKey] === savedJson && !(explicit && pending?.size)) {
      return true;
    }
    if (!explicit && Object.keys(savedAnswers).length === 0) {
      dirtyStepsRef.current.delete(savedKey);
      pendingSaveRef.current = false;
      return true;
    }
    const typed = typedFieldsRef.current[savedKey];
    const answerSources = sentAnswerSources({ fields: Object.keys(savedAnswers), typed, suggested, pending, explicit });
    const wasDirty = dirtyStepsRef.current.delete(savedKey);
    pendingSaveRef.current = false;
    setSavedKey(null);
    setExitFailed(false);
    if (saveErrorStepRef.current === null || saveErrorStepRef.current === savedKey) {
      saveErrorStepRef.current = null;
      setSaveError(null);
    }
    const stillViewing = () => viewedStepKeyRef.current === savedKey;

    try {
      const response = await fetch('/api/public/onboarding/save-step', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          // Sprint 2 / #4: bypass signature, server-verified per request.
          ...(isAmBypass && amToken ? { 'x-am-bypass': amToken, ...(amId ? { 'x-am-id': amId } : {}) } : {}),
        },
        body: JSON.stringify({
          token,
          stepKey: savedKey,
          stepIndex: steps.findIndex((step) => step.key === savedKey),
          answers: savedAnswers,
          completed,
          answerSources,
        }),
      });

      let data: { error?: unknown; validationErrors?: Record<string, string> } | null = null;
      if ((response.headers.get('content-type') ?? '').includes('json')) {
        try {
          data = await response.json();
        } catch {
          data = null;
        }
      }

      if (!response.ok || !data) {
        if (data?.validationErrors && stillViewing()) {
          setErrors(data.validationErrors);
        }
        throw new Error(typeof data?.error === 'string' && data.error ? data.error : SAVE_OFFLINE_MESSAGE);
      }

      if (completed && !completedStepsState.includes(savedKey)) {
        setCompletedStepsState((prev) => [...prev, savedKey]);
      }

      persistedRef.current[savedKey] = savedJson;
      if (explicit && pending) for (const field of Object.keys(savedAnswers)) pending.delete(field);
      if (explicit && suggestedRef.current[savedKey]?.size) {
        suggestedRef.current[savedKey] = new Set();
        setSuggestedVersion((v) => v + 1);
      }
      if (stillViewing()) setSavedKey(savedKey);
      return true;
    } catch (error) {
      if (wasDirty) dirtyStepsRef.current.add(savedKey);
      const message = error instanceof TypeError ? SAVE_OFFLINE_MESSAGE : error instanceof Error ? error.message : 'Failed to save. Please try again.';
      if (stillViewing()) {
        saveErrorStepRef.current = savedKey;
        setSaveError(message);
      } else unseenSaveErrorRef.current ??= message;
      return false;
    }
  };

  // Stage 10 / Fix 4: properly sequence the page-swap so it's invisible
  // to the user. Pre-fix sequence was:
  //   t=0      content fade out begins (500ms)
  //   t=200ms  STEP SWAP + splash starts fading in (400ms)
  //   t=600ms  splash fully opaque
  // The 200-600ms window had the new step rendered behind a half-opaque
  // splash + half-faded-out old content — the operator saw the new
  // content "peek" through. Post-fix sequence:
  //   t=0      splash starts fading in (400ms), old content stays at
  //            opacity 1 — it's behind the splash and getting hidden.
  //   t=450ms  StepTransition fires onCovered. We swap the step + reset
  //            scroll under cover. User sees nothing.
  //   t=1700ms splash starts fading out.
  //   t=2100ms onDone → clear transitioning state, new step is visible.
  const startTransition = useCallback((targetStep: number, message: TransitionMessage) => {
    if (transitioning) return;
    pendingStepRef.current = targetStep;
    setTransitionMessage(message);
    setTransitioning(true);             // splash starts fading in immediately
    // No setContentVisible(false) — the splash covers the content; we
    // don't need to fade the underlying step out in parallel.
  }, [transitioning]);

  // Stage 10 / Fix 4: fires when the splash reaches 100% opacity. Safe
  // to mutate currentStepIndex / scroll position here — the user can't
  // see any of it. No-op when there's no pending step (the first-load
  // welcome interstitial uses the same component but doesn't swap any
  // step; pendingStepRef.current stays null in that case).
  const handleCoverComplete = useCallback(() => {
    const target = pendingStepRef.current;
    if (target !== null) {
      setCurrentStepIndex(target);
      setErrors({});
      // Instant scroll — `behavior: 'smooth'` here would animate after
      // the splash starts fading out, defeating the whole point.
      window.scrollTo({ top: 0 });
    }
  }, []);

  // Called when the interstitial finishes (after fade-out completes)
  const handleTransitionDone = useCallback(() => {
    setTransitioning(false);
    setTransitionMessage(null);
    setContentVisible(true);            // first-load welcome reveal still uses this
    setShowWelcome(false);
    pendingStepRef.current = null;

    // If we were submitting, do that now
    if (pendingSubmitRef.current) {
      pendingSubmitRef.current = false;
    }
  }, []);

  // Handle next step
  const handleNext = async () => {
    // Skip validation for review step
    if (!currentStep.isReviewStep) {
      const validation = validateStepDataForVersion(flowVersion, currentStep.key, stepAnswers, vertical);
      if (!validation.success && validation.errors) {
        setAttempted(true);
        setErrors(validation.errors);
        return;
      }
    }

    // Save with completed = true
    const saved = await saveStep(true, true);

    if (!saved) {
      return;
    }

    // Show cheerleading interstitial and advance
    if (currentStepIndex < steps.length - 1) {
      const nextStep = steps[currentStepIndex + 1];
      const message = getTransitionMessage(
        currentStep.key,
        nextStep.title,
        contactFirstName,
        businessName,
        answers,
        flowVersion,
      );
      startTransition(currentStepIndex + 1, message);
    }
  };

  // Handle previous step (simple fade, no interstitial)
  const handlePrevious = () => {
    if (currentStepIndex > 0 && !transitioning) {
      if (dirtyStepsRef.current.has(currentStep.key) && !currentStep.isReviewStep && currentStep.key !== 'submit') {
        saveStep(completedStepsState.includes(currentStep.key));
      }
      setErrors({});
      setContentVisible(false);
      setTimeout(() => {
        setCurrentStepIndex(currentStepIndex - 1);
        setContentVisible(true);
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }, 300);
    }
  };

  // Handle save and exit
  const handleSaveAndExit = async () => {
    pendingSaveRef.current = false;
    setExitFailed(false);
    unseenSaveErrorRef.current = null;
    const others = [...outstandingRef.current];
    const unsaved = [...dirtyStepsRef.current].filter(
      (key) => key !== currentStep.key && key !== 'submit' && Object.keys(answers[key] || {}).length > 0,
    );
    setExiting(true);
    const results = await Promise.all([
      ...others,
      ...unsaved.map((key) => saveStep(completedStepsState.includes(key), false, key)),
      saveStep(completedStepsState.includes(currentStep.key), true),
    ]);
    setExiting(false);
    if (results.every(Boolean)) setHasExited(true);
    else {
      setSavedKey(null);
      setSaveError((prev) => prev ?? unseenSaveErrorRef.current ?? SAVE_OFFLINE_MESSAGE);
      setExitFailed(true);
    }
  };

  // Handle submit
  const handleSubmit = async () => {
    // Race guard: prevent the autosave useEffect from firing a clobbering save-step after handleSubmit starts.
    pendingSaveRef.current = false;
    // Block submission if there are missing required fields
    if (!canSubmit) {
      setSaveError('Please complete all required fields before submitting. Go back to the "Almost There" step to see what\'s missing.');
      return;
    }

    // Validate final step
    const validation = validateStepDataForVersion(flowVersion, currentStep.key, stepAnswers, vertical);
    if (!validation.success && validation.errors) {
      setAttempted(true);
      setErrors(validation.errors);
      return;
    }

    // Save final step first
    const saved = await saveStep(true, true);

    if (!saved) {
      return;
    }

    // Submit the session
    try {
      const response = await fetch(editMode ? '/api/public/onboarding/resubmit' : '/api/public/onboarding/submit', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          // Sprint 2 / #4: bypass signature, server-verified per request.
          ...(isAmBypass && amToken ? { 'x-am-bypass': amToken, ...(amId ? { 'x-am-id': amId } : {}) } : {}),
        },
        body: JSON.stringify({ token }),
      });

      const data = await response.json();

      if (!response.ok) {
        const stepTitle = data.stepKey ? steps.find((s) => s.key === data.stepKey)?.title : null;
        throw new Error(
          stepTitle ? `${data.error || 'Failed to submit'}: ${stepTitle}` : data.error || 'Failed to submit',
        );
      }

      setChangesReceived(editMode);
      setIsSubmitted(true);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'Failed to submit. Please try again.');
    }
  };

  // Auto-save on every change (short debounce to handle rapid typing)
  // Preserves completed status - never downgrades a completed step
  const pendingSaveRef = useRef(false);

  useEffect(() => {
    if (!dirtyStepsRef.current.has(currentStep.key)) return;
    pendingSaveRef.current = true;

    const timeout = setTimeout(() => {
      // Race guard: the submit step's completed=true is owned solely by handleSubmit — never autosave it.
      if (Object.keys(stepAnswers).length > 0 && !currentStep.isReviewStep && currentStep.key !== 'submit' && pendingSaveRef.current) {
        pendingSaveRef.current = false;
        const isAlreadyCompleted = completedStepsState.includes(currentStep.key);
        saveStep(isAlreadyCompleted);
      }
    }, 800); // Save after 800ms of inactivity - quick enough to feel instant

    return () => clearTimeout(timeout);
  }, [stepAnswers]);

  // Navigate to step - allow navigation to any step.
  //
  // G2 fix: the original code awaited `saveStep` before calling
  // `setCurrentStepIndex`, which meant two rapid clicks raced their
  // save-promises and either click could win — to the user that looked
  // like an off-by-one bug. Now we navigate the UI synchronously and
  // fire the save in the background. The save closure captures the
  // outgoing step's key/index/answers so the POST body is still correct
  // even though state has already advanced.
  // `focusFieldName` is set when the client clicks a specific missing field
  // in the Almost-There summary: navigate to the step AND put the caret in
  // that field, rather than dropping them at the top of a 14-field step to
  // hunt for the one that was named.
  const navigateToStep = (index: number, focusFieldName?: string) => {
    if (index === currentStepIndex) {
      if (focusFieldName) focusFieldRef.current = focusFieldName;
      return;
    }
    if (focusFieldName) focusFieldRef.current = focusFieldName;

    // Click guard: drop clicks while another nav is settling, while the
    // step-advance interstitial is on screen, or within 150ms of the
    // previous click.
    if (isNavigating || transitioning) return;
    const now = Date.now();
    if (now - lastNavClickRef.current < 150) return;
    lastNavClickRef.current = now;

    const shouldSave =
      dirtyStepsRef.current.has(currentStep.key) &&
      Object.keys(stepAnswers).length > 0 && !currentStep.isReviewStep && currentStep.key !== 'submit';
    const isAlreadyCompleted = completedStepsState.includes(currentStep.key);

    setIsNavigating(true);
    setCurrentStepIndex(index);
    setErrors({});
    window.scrollTo({ top: 0, behavior: 'smooth' });

    if (shouldSave) {
      // Fire-and-forget. saveStep's closure still references the OLD
      // currentStep/currentStepIndex/stepAnswers since the save is invoked
      // from this render's scope before React commits the new state.
      saveStep(isAlreadyCompleted).finally(() => setIsNavigating(false));
    } else {
      // No save needed — release the guard after a brief skeleton flash
      // so the user sees motion feedback rather than an instant swap.
      setTimeout(() => setIsNavigating(false), 150);
    }
  };

  // ---------------------------------------------------------------
  // Focus hand-off for the Almost-There summary
  // ---------------------------------------------------------------
  // The step swap is not synchronous: navigateToStep sets state, the
  // transition splash may cover the screen, and StepRenderer mounts the
  // controls afterwards. So poll for the element by id (StepRenderer sets
  // id={field.name} on every control) across a bounded number of frames
  // rather than guessing a delay. Gives up silently -- a summary entry
  // that cannot focus still navigates, which is the pre-existing
  // behaviour, so this can only improve on it.
  useEffect(() => {
    const name = focusFieldRef.current;
    if (!name) return;
    let frames = 0;
    let raf = 0;
    const tryFocus = () => {
      const el = document.getElementById(name) as HTMLElement | null;
      if (el) {
        focusFieldRef.current = null;
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        // focus() after scrollIntoView so the browser does not fight it.
        el.focus({ preventScroll: true });
        return;
      }
      if (frames++ > 120) { focusFieldRef.current = null; return; }
      raf = requestAnimationFrame(tryFocus);
    };
    raf = requestAnimationFrame(tryFocus);
    return () => cancelAnimationFrame(raf);
  }, [currentStepIndex, transitioning]);

  // Calculate progress percentage
  const progressPercentage = ((currentStepIndex + 1) / steps.length) * 100;
  const completedPercentage = (completedStepsState.length / steps.length) * 100;

  // Update scroll indicators
  const updateScrollIndicators = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const { scrollLeft, scrollWidth, clientWidth } = container;
    setCanScrollLeft(scrollLeft > 5);
    setCanScrollRight(scrollLeft < scrollWidth - clientWidth - 5);
  }, []);

  // Scroll navigation handlers
  const scrollNav = useCallback((direction: 'left' | 'right') => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const scrollAmount = 200;
    container.scrollBy({
      left: direction === 'left' ? -scrollAmount : scrollAmount,
      behavior: 'smooth',
    });
  }, []);

  // Scroll current step into view on mount and step change
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    // Find the current step button and scroll it into view
    const buttons = container.querySelectorAll('button');
    const currentButton = buttons[currentStepIndex];
    if (currentButton) {
      currentButton.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    }

    // Update scroll indicators after scrolling
    const timer = setTimeout(updateScrollIndicators, 300);
    return () => clearTimeout(timer);
  }, [currentStepIndex, updateScrollIndicators]);

  // Add scroll event listener
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    container.addEventListener('scroll', updateScrollIndicators);
    updateScrollIndicators(); // Initial check

    return () => container.removeEventListener('scroll', updateScrollIndicators);
  }, [updateScrollIndicators]);

  // Stage 8: rebuilt thank-you screen. Confetti + pop animation + new
  // copy (S12.1 + S12.2 + S12.3 + S12.4) + star rating + Finish CTA all
  // live in <ThankYou />. We hand it the Step-3 business name where
  // available (clients fill that during the form) and fall back to the
  // client_name set at session creation; the account manager is server-
  // sourced (see OnboardingShell prop plumbing) with a friendly default
  // when null on legacy rows.
  if (isSubmitted) {
    const companyName = businessName || clientName || '';
    const amName = accountManager?.trim() || '';
    return <ThankYou companyName={companyName} accountManagerName={amName} token={token} isAmBypass={isAmBypass} amToken={amToken} amId={amId} flowVersion={flowVersion} changesReceived={changesReceived} />;
  }

  if (hasExited) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[var(--bg)] px-4">
        <div className="max-w-md text-center bg-[var(--card)] rounded-xl border border-[var(--border2)] p-8" data-save-exit-screen>
          <h1 className="text-xl font-bold text-[var(--text)] mb-2">
            {editMode ? 'Your changes are saved' : 'Your progress is saved'}
          </h1>
          <p className="text-[var(--muted)] mb-6">
            {editMode
              ? 'They have not been sent yet. Open your link again and press Submit changes when you are ready.'
              : 'You can close this page. Open your link again whenever you are ready and you will pick up where you left off.'}
          </p>
          <button
            type="button"
            onClick={() => setHasExited(false)}
            className="px-6 py-3 bg-[var(--green-fill)] text-[var(--on-green)] rounded-lg font-semibold hover:bg-[var(--green-dim)] transition-all"
          >
            Keep working
          </button>
        </div>
      </div>
    );
  }

  // Render "Almost There" review step
  const renderAlmostThereStep = () => {
    const hasMissingFields = missingFields.length > 0;

    return (
      <div className="space-y-6">
        {hasMissingFields ? (
          <>
            <div className="text-center mb-8">
              <div className="w-16 h-16 mx-auto mb-4 bg-[var(--amber)]/10 rounded-full flex items-center justify-center">
                <svg className="w-8 h-8 text-[var(--amber)]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                </svg>
              </div>
              <h2 className="text-xl font-bold text-[var(--text)] mb-2">
                A few things need your attention
              </h2>
              <p className="text-[var(--muted)]">
                Please complete the following required fields before submitting.
              </p>
            </div>

            <div className="space-y-4">
              {/*
                Every entry is a real <button>, not a clickable <div>. The card
                used to carry the onClick, which meant the whole thing was one
                mouse-only target: a keyboard or screen-reader user could see
                the list and reach none of it. Each field now navigates to its
                own step AND focuses that control, so "Email Address" takes you
                to the email box rather than to the top of a 14-field step.
                Step key and field key both come from the shared
                getMissingRequiredFieldsForVersion derivation -- the same one
                canSubmit uses -- so this list and the submit gate cannot
                disagree.
              */}
              {Object.entries(missingFieldsByStep).map(([stepKey, { stepTitle, stepIndex, fields }]) => (
                <div
                  key={stepKey}
                  className="bg-[var(--amber-soft)] border border-[var(--amber)]/30 rounded-lg overflow-hidden"
                >
                  <button
                    type="button"
                    onClick={() => navigateToStep(stepIndex)}
                    className="w-full flex items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-[var(--amber)]/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--amber)]"
                  >
                    <h3 className="font-semibold text-[var(--amber)]">{stepTitle}</h3>
                    <span className="flex items-center gap-2 shrink-0">
                      <span className="text-xs text-[var(--amber)]">
                        {fields.length} {fields.length === 1 ? 'field' : 'fields'}
                      </span>
                      <svg className="w-5 h-5 text-[var(--amber)]" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                      </svg>
                    </span>
                  </button>
                  <ul className="px-2 pb-2 space-y-1">
                    {fields.map((field) => (
                      <li key={field.fieldName}>
                        <button
                          type="button"
                          onClick={() => navigateToStep(stepIndex, field.fieldName)}
                          className="w-full flex items-center gap-2 rounded-md px-2 py-2 text-left text-sm text-[var(--amber)] transition-colors hover:bg-[var(--amber)]/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--amber)]"
                        >
                          <span className="w-1.5 h-1.5 bg-[var(--amber)] rounded-full shrink-0" aria-hidden="true"></span>
                          <span className="min-w-0 break-words">{field.fieldLabel}</span>
                          <span className="sr-only"> — go to this field on {stepTitle}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </>
        ) : (
          <>
            <div className="text-center mb-8">
              <div className="w-16 h-16 mx-auto mb-4 bg-[var(--green-fill)]/10 rounded-full flex items-center justify-center">
                <svg className="w-8 h-8 text-[var(--green)]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
              </div>
              <h2 className="text-xl font-bold text-[var(--text)] mb-2">
                All required fields are complete!
              </h2>
              <p className="text-[var(--muted)]">
                You&apos;re ready to proceed to the final step.
              </p>
            </div>

            <div className="bg-[var(--green-soft)] border border-[var(--green)]/30 rounded-lg p-6 text-center">
              <p className="text-[var(--green)] font-medium">
                Click &quot;Next&quot; to review and submit your onboarding information.
              </p>
            </div>
          </>
        )}
      </div>
    );
  };

  return (
    <>
      {/* P3 (Stage 7) / Sprint 2 (#3): first-login welcome experience.
          Mounted before the step interstitial so it sits on top of any
          in-flight transition and the user always sees the welcome FIRST
          on a fresh session. v2 sessions get the three-step
          WelcomeAccessWizard (welcome → urgent access → confirmation);
          v1 sessions keep the legacy two-step WelcomeModal because the
          wizard's status fields write to the v2 access_checklist step,
          which doesn't exist in the v1 flow. */}
      {showP3Modal && (
        flowVersion === 'v2' ? (
          <WelcomeAccessWizard
            companyName={clientName}
            onFinish={handleWelcomeWizardFinish}
          />
        ) : (
          <WelcomeModal
            companyName={clientName}
            token={token}
            onDismiss={() => setWelcomeModalOpen(false)}
          />
        )
      )}

      {/* Step Transition Interstitial */}
      <StepTransition
        active={transitioning}
        message={transitionMessage}
        onCovered={handleCoverComplete}
        onDone={handleTransitionDone}
      />

      <div className="min-h-screen bg-[var(--bg)] flex flex-col">
        {/* Header */}
        <header className="bg-[var(--side)]">
          <div className="max-w-6xl mx-auto px-6 py-4 flex items-center justify-between">
            <img src={CLIXSY_LOGO_URL} alt="Clixsy" className="h-8" />
            <div className="px-4 py-2 bg-[var(--card2)] text-[var(--text)] text-sm font-semibold rounded-lg">
              Clixsy Onboarding Portal
            </div>
          </div>

          {/* Progress Bar & Step Navigator */}
          <div className="max-w-6xl mx-auto px-4 sm:px-6 pb-4">
            {/* Progress Bar */}
            <div className="mb-4">
              <div className="flex items-center justify-between text-sm text-[var(--faint)] mb-2">
                <span>Step {currentStepIndex + 1} of {steps.length}</span>
                <span>{Math.round(completedPercentage)}% complete</span>
              </div>
              <div className="h-2 bg-[var(--card2)] rounded-full overflow-hidden">
                <div
                  className="h-full bg-[var(--green-fill)] transition-all duration-300"
                  style={{ width: `${progressPercentage}%` }}
                />
              </div>
            </div>

            {/* Icon Step Navigator with scroll controls */}
            <div className="relative flex items-center justify-center">
              {/* Left scroll button */}
              <button
                onClick={() => scrollNav('left')}
                className={`absolute left-0 z-10 flex items-center justify-center w-8 h-10 bg-gradient-to-r from-[var(--side)] via-[var(--side)] to-transparent transition-opacity ${
                  canScrollLeft ? 'opacity-100' : 'opacity-0 pointer-events-none'
                }`}
                aria-label="Scroll left"
              >
                <svg className="w-5 h-5 text-[var(--text)]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
                </svg>
              </button>

              {/* Left fade indicator */}
              <div className={`absolute left-8 top-0 bottom-0 w-8 bg-gradient-to-r from-[var(--side)] to-transparent z-[5] pointer-events-none transition-opacity ${
                canScrollLeft ? 'opacity-100' : 'opacity-0'
              }`} />

              {/* Scrollable container. Stage 10 / Fix 3 added snap-x +
                  snap-center so finger-swipes land cleanly on an icon.
                  Stage 12 / Fix 1: justify-center on overflow (mobile)
                  was centring the wider-than-viewport icon row, which
                  put the first icon off-screen to the LEFT at scrollLeft=0.
                  scrollIntoView couldn't fully recover because scrollLeft
                  can't go negative — icon 0 stayed clipped. Switching
                  to justify-start on mobile keeps the first icon at the
                  natural left edge (with the existing px-10 buffer
                  reserving room for the chevron + fade overlays). On
                  sm+ where the 12 icons usually fit, justify-center
                  preserves the centered desktop look. */}
              <div
                ref={scrollContainerRef}
                className="flex items-center justify-start sm:justify-center gap-2 overflow-x-auto px-10 py-2 scroll-smooth hide-scrollbar w-full snap-x snap-mandatory"
              >
                {steps.map((step, index) => {
                  const isCompleted = completedStepsState.includes(step.key);
                  const isCurrent = index === currentStepIndex;

                  return (
                    <button
                      key={step.key}
                      onClick={() => navigateToStep(index)}
                      disabled={isNavigating}
                      aria-current={isCurrent ? 'step' : undefined}
                      className={`group relative flex-shrink-0 snap-center w-10 h-10 rounded-lg transition-all cursor-pointer flex items-center justify-center ${
                        isCompleted
                          ? 'bg-[var(--green-fill)] text-[var(--on-green)]'
                          : isCurrent
                          ? 'bg-[var(--card)] text-[var(--text)] ring-2 ring-[var(--green)]'
                          : 'bg-[var(--card2)] text-[var(--muted)] hover:bg-[var(--green-fill)]/20 hover:text-[var(--green)]'
                      } ${isNavigating ? 'opacity-90 cursor-wait' : ''}`}
                      title={step.title}
                    >
                      <svg className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" d={step.icon} />
                      </svg>
                      {/* G1: active-step underline pill — sits just below the
                          icon button, picks up the existing green accent. */}
                      <span
                        aria-hidden
                        className={`pointer-events-none absolute -bottom-1.5 left-1/2 -translate-x-1/2 h-1 rounded-full transition-all duration-200 ${
                          isCurrent ? 'w-6 bg-[var(--green-fill)]' : 'w-0 bg-transparent'
                        }`}
                      />
                      {/* Tooltip */}
                      <span className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 px-2 py-1 bg-[var(--card)] text-[var(--text)] text-xs rounded whitespace-nowrap opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none z-20">
                        {step.title}
                      </span>
                    </button>
                  );
                })}
              </div>

              {/* Right fade indicator */}
              <div className={`absolute right-8 top-0 bottom-0 w-8 bg-gradient-to-l from-[var(--side)] to-transparent z-[5] pointer-events-none transition-opacity ${
                canScrollRight ? 'opacity-100' : 'opacity-0'
              }`} />

              {/* Right scroll button */}
              <button
                onClick={() => scrollNav('right')}
                className={`absolute right-0 z-10 flex items-center justify-center w-8 h-10 bg-gradient-to-l from-[var(--side)] via-[var(--side)] to-transparent transition-opacity ${
                  canScrollRight ? 'opacity-100' : 'opacity-0 pointer-events-none'
                }`}
                aria-label="Scroll right"
              >
                <svg className="w-5 h-5 text-[var(--text)]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                </svg>
              </button>
            </div>
          </div>
        </header>

        {/* Main Content */}
        <main
          className="flex-1 max-w-4xl w-full mx-auto px-4 py-6"
          style={{
            opacity: contentVisible ? 1 : 0,
            transform: contentVisible ? 'translateY(0)' : 'translateY(12px)',
            transition: 'opacity 0.5s ease, transform 0.5s ease',
          }}
        >
          {editMode && (
            <div className="mb-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 p-4 bg-[var(--card)] border border-[var(--border2)] rounded-lg">
              <p className="text-sm text-[var(--text)]">
                You are editing your submitted answers. Your changes are kept for you and reach your
                account manager only when you press <span className="font-semibold">Submit changes</span> on the last step.
              </p>
              <a
                href={`/onboarding/${encodeURIComponent(token)}${amToken ? `?am=${encodeURIComponent(amToken)}${amId ? `&amid=${encodeURIComponent(amId)}` : ''}` : ''}`}
                className="shrink-0 text-sm font-semibold text-[var(--text)] underline"
              >
                Leave without submitting
              </a>
            </div>
          )}

          {/* Website Snapshot (shown on first step only) */}
          {showSnapshot && currentStepIndex === 0 && siteIntelligence && (
            <WebsiteSnapshot
              branding={siteIntelligence.branding}
              insights={siteIntelligence.insights}
              onDismiss={() => setShowSnapshot(false)}
            />
          )}

          {/* Step Title */}
          <div className="text-center mb-4">
            <h1 className="text-2xl font-extrabold text-[var(--text)] mb-1">
              {currentStep.title}
            </h1>
            <p className="text-[var(--muted)] text-sm">
              {currentStep.description}
            </p>
          </div>

          {/* Phase 3 followup: client-side site-intelligence trigger.
              Visible only on step 1 (primary_contact). Drives the analyze
              + poll flow; non-blocking so the client can continue
              filling the form below in parallel. */}
          {currentStep?.key === 'primary_contact' && !editMode && (
            <AnalyzePanel
              state={analyzeState}
              error={analyzeError}
              websiteUrl={(answers['primary_contact']?.website_url as string | undefined) ?? ''}
              hasExistingAnalysis={!!initialSiteIntelligence?.prefill_map}
              onAnalyze={triggerAnalyze}
              onRetry={triggerAnalyze}
              onSkip={skipAnalyze}
            />
          )}

          {/* Content Card */}
          <div className="bg-[var(--card)] rounded-xl shadow-sm border border-[var(--border2)] p-6">
            {/* Error Banner */}
            {saveError && !exitFailed && (
              <div className="mb-6 p-4 bg-[var(--red-soft)] border border-[var(--red)] rounded-lg">
                <div className="flex items-center gap-2">
                  <svg className="w-5 h-5 text-[var(--red)]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                  <span className="text-[var(--red)]">{saveError}</span>
                </div>
                <button
                  onClick={() => setSaveError(null)}
                  className="mt-2 text-sm text-[var(--red)] hover:underline"
                >
                  Dismiss
                </button>
              </div>
            )}

            {/* Step Content — skeleton fallback shown while a step swap
                is in flight so the form card is never blank (acceptance
                criterion: user always sees content or a skeleton, never
                an empty white card). */}
            {isNavigating ? (
              <div className="space-y-5" aria-busy="true" aria-live="polite">
                <div className="h-5 w-1/3 rounded bg-[var(--border)] animate-pulse" />
                <div className="h-10 w-full rounded bg-[var(--border)] animate-pulse" />
                <div className="h-5 w-1/2 rounded bg-[var(--border)] animate-pulse" />
                <div className="h-10 w-full rounded bg-[var(--border)] animate-pulse" />
                <div className="h-5 w-1/4 rounded bg-[var(--border)] animate-pulse" />
                <div className="h-24 w-full rounded bg-[var(--border)] animate-pulse" />
                <span className="sr-only">Loading step content…</span>
              </div>
            ) : currentStep.key === 'access_checklist' ? (
              <AccessChecklistStep
                values={stepAnswers}
                errors={visibleErrors(errors, touchedFields, attempted)}
                onChange={handleFieldChange}
              />
            ) : currentStep.isReviewStep ? (
              renderAlmostThereStep()
            ) : (
              <StepRenderer
                step={currentStep}
                values={stepAnswers}
                errors={visibleErrors(errors, touchedFields, attempted)}
                onChange={handleFieldChange}
                onFieldBlur={handleFieldBlur}
                questionOverrides={siteIntelligence?.question_overrides}
                prefillMap={siteIntelligence?.prefill_map}
                suggestedFields={suggestedFields}
                vertical={vertical}
              />
            )}
          </div>
        </main>

        {/* Footer Navigation */}
        <footer className="sticky bottom-0 bg-[var(--card)] border-t border-[var(--border2)] py-4 px-4">
          <div className="max-w-4xl mx-auto flex items-center justify-between">
            {/* Back Button */}
            <button
              onClick={handlePrevious}
              disabled={currentStepIndex === 0 || transitioning}
              className={`flex items-center gap-2 px-6 py-3 rounded-lg font-semibold transition-all ${
                currentStepIndex === 0 || transitioning
                  ? 'text-[var(--faint)] cursor-not-allowed'
                  : 'text-[var(--text)] border border-[var(--border2)] hover:bg-[var(--bg)]'
              }`}
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
              </svg>
              Back
            </button>

            {/* Save Status Indicator */}
            <div className="flex flex-wrap items-center justify-end gap-3">
              {isSaving || exiting ? (
                <span className="flex items-center gap-2 text-sm text-[var(--muted)]">
                  <svg className="w-4 h-4 animate-spin" fill="none" viewBox="0 0 24 24">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                  </svg>
                  Saving...
                </span>
              ) : savedKey === currentStep.key && !exitFailed && !dirtyStepsRef.current.has(currentStep.key) ? (
                <span className="flex items-center gap-2 text-sm text-[var(--green)]">
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                  </svg>
                  Saved
                </span>
              ) : null}
              {!currentStep.isReviewStep && currentStep.key !== 'submit' && (
                <button
                  type="button"
                  onClick={handleSaveAndExit}
                  disabled={isSaving || exiting || transitioning}
                  className="text-sm font-semibold text-[var(--muted)] underline hover:text-[var(--text)] disabled:opacity-50 whitespace-nowrap"
                >
                  Save and exit
                </button>
              )}
              {exitFailed && saveError && (
                <span role="alert" data-testid="save-exit-error" className="basis-full text-right text-sm text-[var(--red)]">
                  {saveError}
                </span>
              )}
            </div>

            {/* Next/Submit Button. Stage 11 / Fix 1: the disabled
                "Complete All Fields" copy was wrapping to two lines on
                Android (~360px) — the green check ended up below the
                text. Reduced horizontal padding on mobile + shorter
                "Complete" copy on sm-and-below + whitespace-nowrap so
                it never wraps regardless of viewport. Desktop sees the
                full "Complete All Fields" still. */}
            {currentStepIndex === steps.length - 1 ? (
              <button
                onClick={handleSubmit}
                disabled={isSaving || !canSubmit || transitioning}
                className={`flex items-center gap-2 px-5 sm:px-8 py-3 rounded-lg font-semibold transition-all whitespace-nowrap ${
                  canSubmit
                    ? 'bg-[var(--green-fill)] text-[var(--on-green)] hover:bg-[var(--green-dim)]'
                    : 'bg-[var(--border2)] text-[var(--faint)] cursor-not-allowed'
                } disabled:opacity-50`}
              >
                {isSaving ? (
                  'Submitting...'
                ) : canSubmit ? (
                  editMode ? 'Submit changes' : 'Submit'
                ) : (
                  <>
                    <span className="sm:hidden">Complete</span>
                    <span className="hidden sm:inline">Complete All Fields</span>
                  </>
                )}
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
              </button>
            ) : (
              <button
                onClick={handleNext}
                disabled={isSaving || transitioning}
                className="flex items-center gap-2 px-5 sm:px-8 py-3 bg-[var(--green-fill)] text-[var(--on-green)] rounded-lg font-semibold hover:bg-[var(--green-dim)] transition-all disabled:opacity-50 whitespace-nowrap"
              >
                Next
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                </svg>
              </button>
            )}
          </div>
        </footer>
      </div>
    </>
  );
}
