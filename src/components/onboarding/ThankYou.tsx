'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import confetti from 'canvas-confetti';
import Link from 'next/link';

const CLIXSY_LOGO_URL = 'https://res.cloudinary.com/dovgh19xr/image/upload/v1766427227/new_logo_nvrux0.svg';

// Brand green palette pulled from globals.css `--clix-green*` tokens.
// Hardcoded here because canvas-confetti can't read CSS variables (it
// renders to a canvas overlay, not a styled element).
const BRAND_GREENS = ['#25DC7F', '#1DB96A', '#5be8a8', '#0f6c3c', '#9bf0c2'];

interface ThankYouProps {
  companyName: string;
  accountManagerName: string;
  token: string;
  /**
   * Sprint 2 / #4: bypass header for the feedback POST. Under AM bypass
   * the route no-ops (an AM must not write client sentiment), but the
   * header is still needed so the call returns 200 rather than 401 on a
   * PIN-set session — keeps the star UI from logging an error.
   */
  amToken?: string | null;
  amId?: string | null;
  isAmBypass?: boolean;
  /** v2 sessions get the post-submit "Update account access" and "Edit your answers" entries. */
  flowVersion?: 'v1' | 'v2';
  /** True right after the client resubmitted edits to an already-submitted form. */
  changesReceived?: boolean;
}

/**
 * Rebuilt post-submit screen (Stage 8 / S12.1–S12.4).
 *
 *   S12.1  Brand-green confetti explosion on mount + 400ms pop-in
 *          animation on the message card (CSS keyframe `clixsy-pop-in`
 *          in globals.css).
 *   S12.2  New copy. {{Company name}} from Step 3 (or session client
 *          name fallback). {{Account manager name}} from Stage 1's
 *          `onboarding_sessions.account_manager` (or "your account
 *          manager" fallback). Both interpolated server-side and
 *          passed in as props so they're guaranteed to match the
 *          persisted state.
 *   S12.3  No "close this window" line.
 *   S12.4  5 clickable stars, "Finish onboarding" button. Rating is
 *          optional; Finish never depends on a rating having been
 *          recorded. POST to /api/public/onboarding/submit-feedback
 *          when stars are clicked or when Finish is clicked with a
 *          set rating.
 *
 * Final state per S12.4: clicking Finish swaps the card to a calm
 * "thanks, see you soon" state. We avoid `window.close()` because
 * browsers reject it for tabs not opened via `window.open()`, and
 * we avoid an external redirect because there's no guaranteed
 * brand-home URL for every deployment.
 */
export default function ThankYou({ companyName, accountManagerName, token, amToken = null, amId = null, isAmBypass = false, flowVersion, changesReceived = false }: ThankYouProps) {
  const [hoveredStar, setHoveredStar] = useState(0);
  const [selectedRating, setSelectedRating] = useState<number>(0);
  const [submittingRating, setSubmittingRating] = useState(false);
  const [ratingPersisted, setRatingPersisted] = useState(false);
  const [finished, setFinished] = useState(false);
  const confettiFiredRef = useRef(false);

  // Confetti fires once on mount. canvas-confetti spawns its own canvas
  // sized to the viewport, so we don't need to manage one ourselves.
  useEffect(() => {
    if (confettiFiredRef.current || changesReceived) return;
    confettiFiredRef.current = true;
    const fire = (originX: number) =>
      confetti({
        particleCount: 80,
        spread: 75,
        origin: { x: originX, y: 0.55 },
        colors: BRAND_GREENS,
        scalar: 1,
        ticks: 220,
        gravity: 1.1,
        startVelocity: 45,
      });
    fire(0.15);
    fire(0.85);
    // A small follow-up burst from the centre 200ms later — feels less
    // mechanical than a single shot.
    const t = setTimeout(() => {
      confetti({
        particleCount: 60,
        spread: 100,
        origin: { x: 0.5, y: 0.4 },
        colors: BRAND_GREENS,
        scalar: 0.9,
      });
    }, 220);
    return () => clearTimeout(t);
  }, [changesReceived]);

  const persistRating = useCallback(
    async (rating: number) => {
      setSubmittingRating(true);
      try {
        const resp = await fetch('/api/public/onboarding/submit-feedback', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(isAmBypass && amToken ? { 'x-am-bypass': amToken, ...(amId ? { 'x-am-id': amId } : {}) } : {}),
          },
          body: JSON.stringify({ token, rating }),
        });
        if (resp.ok) {
          setRatingPersisted(true);
        } else {
          console.warn('submit-feedback failed', await resp.text().catch(() => ''));
        }
      } catch (err) {
        console.warn('submit-feedback network error', err);
      } finally {
        setSubmittingRating(false);
      }
    },
    [token, isAmBypass, amToken, amId]
  );

  const handleStarClick = (n: number) => {
    setSelectedRating(n);
    void persistRating(n);
  };

  const handleFinish = () => {
    setFinished(true);
  };

  // Friendly fallbacks per the doc.
  const company = companyName?.trim() || 'friend';
  const amRaw = accountManagerName?.trim() || '';
  // Treat the admin placeholder names as "no AM assigned yet" so the client
  // never sees an internal label like "Auto-created (unassigned)".
  const amIsPlaceholder =
    !amRaw ||
    amRaw.toLowerCase() === 'unassigned' ||
    amRaw.toLowerCase() === 'auto-created (unassigned)';
  const am = amIsPlaceholder ? 'your account manager' : amRaw;

  return (
    <div className="min-h-screen bg-[var(--bg)]">
      <header className="bg-[var(--side)]">
        <div className="max-w-6xl mx-auto px-6 py-4 flex items-center justify-between">
          <img src={CLIXSY_LOGO_URL} alt="Clixsy" className="h-8" />
          <div className="px-4 py-2 bg-[var(--card2)] text-[var(--text)] text-sm font-semibold rounded-lg">
            Clixsy Onboarding Portal
          </div>
        </div>
      </header>

      <div className="flex items-center justify-center px-4 py-16">
        <div className="max-w-xl w-full p-10 bg-[var(--card)] rounded-2xl shadow-lg text-center animate-clixsy-pop-in">
          {finished ? (
            // Final neutral state per S12.4.
            <>
              <div className="w-14 h-14 mx-auto mb-5 bg-[var(--green-fill)]/10 rounded-full flex items-center justify-center">
                <svg className="w-7 h-7 text-[var(--green)]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
              </div>
              <h1 className="text-2xl font-extrabold text-[var(--text)] mb-3">Thanks again — see you soon.</h1>
              <p className="text-[var(--muted)]">
                {am === 'your account manager' ? am.charAt(0).toUpperCase() + am.slice(1) : am} will be in touch shortly.
                {ratingPersisted && ' Thanks for the rating!'}
              </p>
            </>
          ) : (
            <>
              <div className="w-16 h-16 mx-auto mb-6 bg-[var(--green-fill)]/10 rounded-full flex items-center justify-center">
                <svg className="w-8 h-8 text-[var(--green)]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
              </div>

              {changesReceived && (
                <p
                  className="mb-6 p-4 bg-[var(--green-soft)] border border-[var(--green)]/30 rounded-lg text-[var(--green)] font-medium"
                  role="status"
                >
                  Your changes were received. Your account manager can see your updated answers.
                </p>
              )}

              {/* S12.2 — new copy with company + AM interpolation. */}
              <h1
                className="text-2xl font-extrabold text-[var(--text)] mb-3"
                style={{ overflowWrap: 'anywhere', wordBreak: 'break-word' }}
              >
                We&apos;ve got all your onboarding details, thank you, {company}!
              </h1>
              <p className="text-[var(--text)] mb-8">
                We&apos;re looking forward to welcoming you to the Clixsy experience.
              </p>

              <div className="text-left mb-8 border-t border-[var(--border2)] pt-6">
                <h2 className="text-lg font-bold text-[var(--text)] mb-2">What happens next?</h2>
                <p className="text-[var(--muted)]">
                  Our team will review all your information and prepare the last few steps in
                  getting you onboarded. You can expect an email from your personal account
                  manager, <span className="font-semibold text-[var(--text)]">{am}</span>, soon!
                </p>
              </div>

              {/* S12.4 — star rating. Hover fills left-to-right; click locks in. */}
              <div className="border-t border-[var(--border2)] pt-6 mb-6">
                <h3 className="text-sm font-semibold text-[var(--text)] mb-3">
                  How would you rate our onboarding process?
                </h3>
                <div
                  className="flex justify-center gap-2"
                  onMouseLeave={() => setHoveredStar(0)}
                  role="radiogroup"
                  aria-label="Onboarding experience rating"
                >
                  {[1, 2, 3, 4, 5].map((n) => {
                    const active = (hoveredStar || selectedRating) >= n;
                    return (
                      <button
                        key={n}
                        type="button"
                        role="radio"
                        aria-checked={selectedRating === n}
                        aria-label={`${n} star${n === 1 ? '' : 's'}`}
                        onMouseEnter={() => setHoveredStar(n)}
                        onClick={() => handleStarClick(n)}
                        disabled={submittingRating}
                        className="p-1 transition-transform hover:scale-110 focus:outline-none focus:ring-2 focus:ring-[var(--green)]/40 rounded"
                      >
                        <svg
                          className={`w-8 h-8 transition-colors ${
                            active ? 'text-[var(--green)]' : 'text-[var(--muted)]'
                          }`}
                          fill="currentColor"
                          viewBox="0 0 24 24"
                          aria-hidden
                        >
                          <path d="M12 17.27l5.18 3.73-1.64-6.81L21 9.24l-6.91-.59L12 2 9.91 8.65 3 9.24l5.46 4.95-1.64 6.81z" />
                        </svg>
                      </button>
                    );
                  })}
                </div>
                {ratingPersisted && (
                  <p className="mt-3 text-xs text-[var(--green)] font-medium" aria-live="polite">
                    Thanks for the feedback!
                  </p>
                )}
              </div>

              <button
                type="button"
                onClick={handleFinish}
                className="w-full py-3 bg-[var(--green-fill)] text-[var(--on-green)] rounded-lg font-semibold hover:bg-[var(--green-dim)] transition-colors"
              >
                Finish onboarding
              </button>
              {flowVersion === 'v2' && (
                <Link
                  href={`/onboarding/${encodeURIComponent(token)}?view=access${amToken ? `&am=${encodeURIComponent(amToken)}${amId ? `&amid=${encodeURIComponent(amId)}` : ''}` : ''}`}
                  className="block w-full mt-3 py-3 text-center border border-[var(--border2)] text-[var(--text)] rounded-lg font-semibold hover:bg-[var(--card2)] transition-colors"
                >
                  Update account access
                </Link>
              )}
              {flowVersion === 'v2' && (
                // A full page load, not a client-side Link: the wizard has to
                // fetch the saved answers fresh, including any just resubmitted.
                <a
                  href={`/onboarding/${encodeURIComponent(token)}?view=edit${amToken ? `&am=${encodeURIComponent(amToken)}${amId ? `&amid=${encodeURIComponent(amId)}` : ''}` : ''}`}
                  className="block w-full mt-3 py-3 text-center border border-[var(--border2)] text-[var(--text)] rounded-lg font-semibold hover:bg-[var(--card2)] transition-colors"
                >
                  Edit your answers
                </a>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
