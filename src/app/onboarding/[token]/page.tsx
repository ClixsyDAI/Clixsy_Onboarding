import { notFound } from 'next/navigation';
import OnboardingShell from '@/components/onboarding/OnboardingShell';
import { getSessionByToken } from '@/lib/supabase/server';

interface OnboardingPageProps {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ am?: string; amid?: string; view?: string }>;
}

/**
 * Stage 7: the page is now a thin server-component shell. All session
 * data loading + PIN gating happens client-side in OnboardingShell so
 * that:
 *   1. The PIN cookie can be set by the verify-pin endpoint and read on
 *      the subsequent fetch in the same render lifecycle (a server
 *      render can't see a cookie set by a fetch it kicked off).
 *   2. The page never renders an authenticated view server-side for a
 *      user who hasn't yet entered their PIN — eliminating the "form
 *      flashed briefly before redirecting to PIN" failure mode.
 */
export default async function OnboardingPage({ params, searchParams }: OnboardingPageProps) {
  const { token } = await params;
  // Sprint 2 / #4: AM-bypass signature rides the `am` query param. Passed
  // through verbatim — verification is server-side in every API route.
  const { am, amid, view } = await searchParams;

  // An unknown token answers 404 with the branded not-found page. A failed
  // lookup throws into the branded error page.
  let session;
  try {
    session = await getSessionByToken(token);
  } catch (err) {
    console.error('onboarding page: session lookup failed', err instanceof Error ? err.message : 'unknown error');
    throw err;
  }
  if (session === null) notFound();

  return <OnboardingShell token={token} amToken={am ?? null} amId={amid ?? null} view={view ?? null} />;
}

export async function generateMetadata() {
  return {
    title: 'Client Onboarding',
    description: 'Complete your onboarding to get started',
  };
}
