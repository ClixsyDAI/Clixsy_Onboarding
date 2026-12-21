// Run: npx tsx src/__tests__/onboarding-token-page.test.ts (also collected by `npm test`)
//
// An unknown onboarding token must answer 404 through notFound(), not a 200
// shell. Supabase is stubbed at fetch.

process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://supabase.test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test-key';

import assert from 'node:assert/strict';

const realFetch = globalThis.fetch;

function stub(respond: () => Response) {
  globalThis.fetch = (async () => respond()) as typeof fetch;
}

async function run() {
  const { default: Page } = await import('../app/onboarding/[token]/page');
  const props = { params: Promise.resolve({ token: 'nope' }), searchParams: Promise.resolve({}) };

  stub(() => new Response(JSON.stringify({ code: 'PGRST116', message: 'no rows' }), { status: 406, headers: { 'content-type': 'application/json' } }));
  await assert.rejects(
    () => Page(props),
    (e: unknown) => String((e as { digest?: string }).digest).includes('404'),
    'unknown token calls notFound()',
  );

  stub(() => new Response(JSON.stringify({ id: 's1', token: 'nope' }), { status: 200, headers: { 'content-type': 'application/json' } }));
  const el = await Page(props);
  assert.ok(el, 'known token renders the shell');

  globalThis.fetch = realFetch;
  console.log('onboarding-token-page: all passed');
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
