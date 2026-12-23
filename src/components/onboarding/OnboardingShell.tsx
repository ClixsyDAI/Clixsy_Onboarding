'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import PinEntry from './PinEntry';
import Wizard from './Wizard';
import PostSubmitAccessView from './PostSubmitAccessView';
import { mergeDraftsOverAnswers } from '@/lib/onboarding/wizard-state';

/**
 * Client-side shell for /onboarding/[token]. Handles the three states
 * the server-side guard can return:
 *
 *   1. needsPin       → render <PinEntry />
 *   2. locked         → render the locked screen
 *   3. ok             → render <Wizard /> with the full payload
 *
 * The PIN entry success callback re-fetches the session — the cookie
 * Set on success means the second fetch comes back as 'ok' with the
 * full payload, and the wizard renders without a full page reload.
 *
 * Kept lightweight: just orchestrates fetch + state. PIN UX lives in
 * <PinEntry />, wizard logic in <Wizard />.
 */

// Wizard accepts a richer SiteIntelligenceData shape; we just pass the
// API response straight through without re-typing here.
type SiteIntelligence = Record<string, unknown>;

interface SessionPayload {
  session: {
    id: string;
    status: 'draft' | 'in_progress' | 'submitted';
    currentStep: number;
    flowVersion: 'v1' | 'v2';
    logoUrl: string | null;
    lastSavedAt: string | null;
    submittedAt: string | null;
    pinSet: boolean;
    welcomeWizardSeen: boolean;
    /** Sprint 2 / #4: server-verified AM-bypass flag for this load. */
    isAmBypass?: boolean;
    /** Stage 8: rendered on the rebuilt thank-you screen. May be null on legacy rows. */
    accountManager: string | null;
    /**
     * Stage 9 / home-services PR: drives Step 7 branching, per-vertical
     * field labels, requiredWhen predicates, and the cascade source for
     * `case_priority` vs `service_priority`. Defaults to 'law_firm'
     * server-side for legacy rows where the column wasn't yet set.
     */
    vertical: 'law_firm' | 'home_services' | 'other';
  };
  client: { name: string; contactName: string };
  answers: Record<string, { answers: Record<string, unknown>; completed: boolean }>;
  /** Unsent edits to a submitted form, by step. Only on a submitted session. */
  drafts?: Record<string, Record<string, unknown>>;
  /** Saved answers that match the scan's suggestion and have no recorded source, by step. */
  pendingConfirm?: Record<string, string[]>;
  siteIntelligence: SiteIntelligence | null;
  /** Auto-prefill resume: a linked scan that's in-flight or failed at
   *  load time. Lets the wizard resume polling / show retry instead of
   *  the idle trigger. Null when no scan or a completed one. */
  siteIntelligencePending?: {
    recordId: string;
    status: string;
    error: string | null;
  } | null;
}

interface GateResponse {
  needsPin?: boolean;
  locked?: 'permanent' | 'rate_limited';
  retryAfter?: string | null;
  client?: { name: string };
}

const CLIXSY_LOGO_URL = 'https://res.cloudinary.com/dovgh19xr/image/upload/v1766427227/new_logo_nvrux0.svg';

export default function OnboardingShell({
  token,
  amToken = null,
  amId = null,
  view = null,
}: {
  token: string;
  /**
   * Sprint 2 / #4: AM-bypass signature from the page URL's `am` query
   * param. Forwarded to the session API (which verifies it server-side)
   * and down to the Wizard so mutating calls can attach it as a header.
   */
  amToken?: string | null;
  /** The AM identity from the URL's `amid` query param, verified server-side with the signature. */
  amId?: string | null;
  /**
   * Step 3: the `view` query param. When 'access' on a submitted session,
   * render the post-submit access-update view instead of the wizard. When
   * 'edit' on a submitted v2 session, reopen the wizard for editing.
   */
  view?: string | null;
}) {
  const [loading, setLoading] = useState(true);
  const [payload, setPayload] = useState<SessionPayload | null>(null);
  const [gate, setGate] = useState<GateResponse | null>(null);
  const [notFound, setNotFound] = useState(false);
  // Stage 9 defensive: tracks server-config / transient backend failures
  // (e.g. preview deploy missing SUPABASE_SERVICE_ROLE_KEY, a Supabase
  // outage, etc.) separately from the existing PIN-gate / locked / 404
  // paths. The pre-fix code path treated *any* non-{needsPin,locked,404}
  // response as a SessionPayload, which crashed the Wizard with
  // `Cannot read properties of undefined (reading 'currentStep')` when
  // the server returned a 500 body of `{error: '…'}`.
  const [loadError, setLoadError] = useState<{ message: string; detail?: string } | null>(null);

  const fetchSession = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      let resp: Response;
      try {
        const amQuery = amToken ? `&am=${encodeURIComponent(amToken)}${amId ? `&amid=${encodeURIComponent(amId)}` : ''}` : '';
        resp = await fetch(`/api/public/onboarding/session?token=${encodeURIComponent(token)}${amQuery}`, {
          cache: 'no-store',
        });
      } catch (networkErr) {
        // Network failure (offline, DNS, CORS). Distinct from server-side error.
        setLoadError({
          message: 'Could not reach the onboarding service.',
          detail: networkErr instanceof Error ? networkErr.message : 'Network request failed.',
        });
        return;
      }
      if (resp.status === 404) {
        setNotFound(true);
        return;
      }
      const data = await resp.json().catch(() => ({}));

      // PIN-gate / locked paths: handled regardless of HTTP status because
      // the API returns 401 for needsPin and 423/429 for locked, with the
      // gate shape in the body.
      if (data.needsPin || data.locked) {
        setGate(data as GateResponse);
        setPayload(null);
        return;
      }

      // Everything else — only treat as a SessionPayload if the response
      // is OK and actually looks like one. A 500 body of `{error: '…'}`
      // used to fall through to `setPayload(data)` here, which then made
      // the Wizard read `payload.session.currentStep` off undefined and
      // crash the React tree before the user could even see the PIN gate.
      if (!resp.ok || !data || typeof data !== 'object' || !('session' in data)) {
        const detail =
          (data && typeof data === 'object' && 'detail' in data && typeof data.detail === 'string')
            ? data.detail
            : (data && typeof data === 'object' && 'error' in data && typeof data.error === 'string')
              ? data.error
              : `HTTP ${resp.status} ${resp.statusText}`;
        setLoadError({
          message: 'Something went wrong loading this session.',
          detail,
        });
        return;
      }

      setPayload(data as SessionPayload);
      setGate(null);
    } finally {
      setLoading(false);
    }
  }, [token, amToken, amId]);

  useEffect(() => {
    void fetchSession();
  }, [fetchSession]);

  // The payload loaded before a first submission still says in_progress. When
  // the URL moves to another view (thank-you -> ?view=access), reload it so the
  // view renders against the submitted session rather than the stale one.
  const lastView = useRef(view);
  useEffect(() => {
    if (lastView.current === view) return;
    lastView.current = view;
    void fetchSession();
  }, [view, fetchSession]);

  if (loading && !payload && !gate) {
    return (
      <div className="min-h-screen bg-[var(--bg)] flex items-center justify-center">
        <div className="text-[var(--muted)] text-sm">Loading…</div>
      </div>
    );
  }

  if (notFound) {
    return (
      <div className="min-h-screen bg-[var(--bg)] flex items-center justify-center px-4">
        <div className="max-w-md text-center">
          <h1 className="text-xl font-bold text-[var(--text)] mb-2">Onboarding link not found</h1>
          <p className="text-sm text-[var(--muted)]">
            Please double-check the URL or contact your Clixsy account manager.
          </p>
        </div>
      </div>
    );
  }

  // Stage 9 defensive: backend / network failure state. Replaces the
  // pre-fix crash where a 500 response slipped through as a SessionPayload
  // and threw inside the Wizard. Surfaces a non-actionable but clear
  // error to the user (and a Retry button) without unmounting React.
  if (loadError) {
    return (
      <div className="min-h-screen bg-[var(--bg)] flex flex-col">
        <header className="bg-[var(--side)]">
          <div className="max-w-6xl mx-auto px-6 py-4 flex items-center justify-between">
            <img src={CLIXSY_LOGO_URL} alt="Clixsy" className="h-8" />
            <div className="px-4 py-2 bg-[var(--card2)] text-[var(--text)] text-sm font-semibold rounded-lg">
              Clixsy Onboarding Portal
            </div>
          </div>
        </header>
        <main className="flex-1 flex items-center justify-center px-4 py-12">
          <div className="w-full max-w-md bg-[var(--card)] rounded-2xl shadow-lg p-8 border border-[var(--border2)] text-center">
            <div className="w-12 h-12 mx-auto mb-4 bg-[var(--red-soft)] rounded-full flex items-center justify-center">
              <svg className="w-6 h-6 text-[var(--red)]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
            </div>
            <h1 className="text-xl font-bold text-[var(--text)] mb-2">{loadError.message}</h1>
            <p className="text-sm text-[var(--muted)] mb-2">
              We hit a temporary issue loading your session. Please try again in a moment, or contact your Clixsy account manager if this keeps happening.
            </p>
            {loadError.detail && (
              <p className="text-xs text-[var(--faint)] mb-4 font-mono break-all">{loadError.detail}</p>
            )}
            <button
              type="button"
              onClick={() => void fetchSession()}
              className="inline-flex items-center justify-center px-4 py-2 bg-[var(--green-fill)] text-[var(--on-green)] rounded-lg text-sm font-semibold hover:bg-[var(--green-dim)] transition-colors"
            >
              Try again
            </button>
          </div>
        </main>
      </div>
    );
  }

  if (gate?.locked === 'permanent') {
    return (
      <div className="min-h-screen bg-[var(--bg)] flex flex-col">
        <header className="bg-[var(--side)]">
          <div className="max-w-6xl mx-auto px-6 py-4 flex items-center justify-between">
            <img src={CLIXSY_LOGO_URL} alt="Clixsy" className="h-8" />
            <div className="px-4 py-2 bg-[var(--card2)] text-[var(--text)] text-sm font-semibold rounded-lg">
              Clixsy Onboarding Portal
            </div>
          </div>
        </header>
        <main className="flex-1 flex items-center justify-center px-4 py-12">
          <div className="w-full max-w-md bg-[var(--card)] rounded-2xl shadow-lg p-8 border border-[var(--border2)] text-center">
            <div className="w-12 h-12 mx-auto mb-4 bg-[var(--red-soft)] rounded-full flex items-center justify-center">
              <svg className="w-6 h-6 text-[var(--red)]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 18c-.77 1.333.192 3 1.732 3zM12 9v4" />
              </svg>
            </div>
            <h1 className="text-xl font-bold text-[var(--text)] mb-2">This link is locked</h1>
            <p className="text-sm text-[var(--muted)]">
              Too many incorrect PIN attempts. Please contact your Clixsy account manager to reissue access.
            </p>
          </div>
        </main>
      </div>
    );
  }

  if (gate?.needsPin || gate?.locked === 'rate_limited') {
    return (
      <PinEntry
        token={token}
        clientName={gate.client?.name ?? ''}
        initialLock={gate.locked === 'rate_limited' ? { kind: 'rate_limited', retryAfter: gate.retryAfter ?? undefined } : null}
        onSuccess={fetchSession}
      />
    );
  }

  if (payload) {
    // Step 3: post-submit access-update view. Only for a submitted session
    // with ?view=access; otherwise fall through to the normal wizard (which
    // renders the thank-you screen for submitted sessions).
    if (payload.session.status === 'submitted' && view === 'access') {
      return (
        <PostSubmitAccessView
          token={token}
          amToken={amToken}
          amId={amId}
          isAmBypass={payload.session.isAmBypass ?? false}
          flowVersion={payload.session.flowVersion}
          initialAccessAnswers={payload.answers['access_checklist']?.answers ?? {}}
        />
      );
    }
    // Edit after submission: the wizard reopens at step 1 with every step
    // reachable, the saved answers and any unsent drafts on top. Edits go to
    // drafts and reach the Workbook only on "Submit changes".
    const editing =
      payload.session.status === 'submitted' &&
      payload.session.flowVersion === 'v2' &&
      view === 'edit';
    return (
      <Wizard
        key={editing ? 'edit' : 'main'}
        editMode={editing}
        pendingConfirm={payload.pendingConfirm}
        token={token}
        initialStep={editing ? 0 : payload.session.currentStep}
        initialAnswers={editing ? mergeDraftsOverAnswers(payload.answers, payload.drafts ?? {}) : payload.answers}
        sessionStatus={payload.session.status}
        flowVersion={payload.session.flowVersion}
        clientName={payload.client.name}
        contactName={payload.client.contactName}
        welcomeWizardSeen={payload.session.welcomeWizardSeen}
        accountManager={payload.session.accountManager}
        vertical={payload.session.vertical}
        isAmBypass={payload.session.isAmBypass ?? false}
        amToken={amToken}
          amId={amId}
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        siteIntelligence={editing ? null : (payload.siteIntelligence as any)}
        pendingSiteIntelligence={editing ? null : (payload.siteIntelligencePending ?? null)}
      />
    );
  }

  return null;
}
