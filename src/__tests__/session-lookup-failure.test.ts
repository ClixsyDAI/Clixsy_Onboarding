// Run: npx tsx src/__tests__/session-lookup-failure.test.ts (also collected by `npm test`)
//
// A database failure while looking up a session must never read as an unknown
// link: the page throws into the error page, and every route answers 5xx.
// Only "no such token" (PGRST116) is not found. Supabase is stubbed at fetch.

process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://supabase.test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test-key';

import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';

const realFetch = globalThis.fetch;
const realError = console.error;

type Handler = (r: NextRequest) => Promise<Response>;
type Mode = 'no-row' | 'http-error' | 'network';

function stub(mode: Mode) {
  globalThis.fetch = (async () => {
    if (mode === 'network') throw new TypeError('fetch failed');
    if (mode === 'http-error') {
      return new Response(JSON.stringify({ code: '42501', message: 'permission denied' }), { status: 403, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ code: 'PGRST116', message: 'no rows' }), { status: 406, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

function post(path: string, body: Record<string, unknown>) {
  if (path.endsWith('/onboarding/session')) return new NextRequest(`http://localhost${path}?token=t`);
  return new NextRequest(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const routes: Array<{ name: string; load: () => Promise<unknown>; path: string; body: Record<string, unknown> }> = [
  { name: 'session', load: () => import('../app/api/public/onboarding/session/route'), path: '/api/public/onboarding/session', body: { token: 't' } },
  { name: 'save-step', load: () => import('../app/api/public/onboarding/save-step/route'), path: '/api/public/onboarding/save-step', body: { token: 't', stepKey: 'k', stepIndex: 0, answers: {} } },
  { name: 'submit', load: () => import('../app/api/public/onboarding/submit/route'), path: '/api/public/onboarding/submit', body: { token: 't' } },
  { name: 'submit-feedback', load: () => import('../app/api/public/onboarding/submit-feedback/route'), path: '/api/public/onboarding/submit-feedback', body: { token: 't', rating: 5 } },
  { name: 'update-access', load: () => import('../app/api/public/onboarding/update-access/route'), path: '/api/public/onboarding/update-access', body: { token: 't', answers: { a: 1 } } },
  { name: 'resubmit', load: () => import('../app/api/public/onboarding/resubmit/route'), path: '/api/public/onboarding/resubmit', body: { token: 't' } },
  { name: 'site-intelligence status', load: () => import('../app/api/public/site-intelligence/status/route'), path: '/api/public/site-intelligence/status', body: { token: 't' } },
  { name: 'site-intelligence analyze', load: () => import('../app/api/public/site-intelligence/analyze/route'), path: '/api/public/site-intelligence/analyze', body: { token: 't', websiteUrl: 'https://example.com' } },
];

async function run() {
  console.error = () => {};
  const { getSessionByToken } = await import('../lib/supabase/server');
  const { default: Page } = await import('../app/onboarding/[token]/page');
  const props = { params: Promise.resolve({ token: 'x' }), searchParams: Promise.resolve({}) };
  const is404 = (e: unknown) => String((e as { digest?: string }).digest).includes('404');

  stub('no-row');
  assert.equal(await getSessionByToken('x'), null, 'no row resolves null');
  await assert.rejects(() => Page(props), is404, 'page: unknown token is notFound');

  for (const mode of ['http-error', 'network'] as const) {
    stub(mode);
    await assert.rejects(() => getSessionByToken('x'), /session lookup failed/, `${mode}: lookup rejects`);
    await assert.rejects(
      () => Page(props),
      (e: unknown) => !is404(e) && /session lookup failed/.test(String((e as Error).message)),
      `${mode}: page throws to the error page, not notFound`,
    );
  }

  for (const r of routes) {
    const mod = (await r.load()) as { POST?: Handler; GET?: Handler; default?: { POST?: Handler; GET?: Handler } };
    const POST = (mod.POST ?? mod.GET ?? mod.default!.POST ?? mod.default!.GET) as Handler;
    stub('no-row');
    const missing = await POST(post(r.path, r.body));
    assert.equal(missing.status, 404, `${r.name}: unknown token stays 404`);
    for (const mode of ['http-error', 'network'] as const) {
      stub(mode);
      const res = await POST(post(r.path, r.body));
      assert.ok(res.status >= 500 && res.status < 600, `${r.name}: ${mode} answers 5xx, got ${res.status}`);
    }
  }

  globalThis.fetch = realFetch;
  console.error = realError;
  console.log('session-lookup-failure: all passed');
}

run().catch((e) => {
  console.error = realError;
  console.error(e);
  process.exit(1);
});
