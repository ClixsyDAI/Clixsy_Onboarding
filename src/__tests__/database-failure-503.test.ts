// Run: npx tsx src/__tests__/database-failure-503.test.ts (also collected by `npm test`)
//
// A database failure must answer 503 with the app's error body and a
// Retry-After hint on every route, never a 4xx or a bare 500. Supabase is
// stubbed at fetch: the session row is served normally and exactly one table
// call fails, as an HTTP error from PostgREST and as a dropped connection.
// Bad input and "no such row" must keep their own statuses.

process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://supabase.test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test-key';
process.env.SHARED_INTEGRATION_BEARER_TOKEN = 'test-bearer';

import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { databaseUnavailable, isDatabaseFailure, isNoRowError, DatabaseError } from '../lib/supabase/db-failure';

const realFetch = globalThis.fetch;
const realError = console.error;
const realWarn = console.warn;

type Mode = 'http-error' | 'network';
type Fail = { table: string; method: string };

function sessionRow(status: string) {
  return {
    id: 's1',
    agency_id: 'a1',
    client_id: 'c1',
    token: 't',
    status,
    flow_version: 'v2',
    current_step: 1,
    vertical: 'law_firm',
    pin_hash: null,
    pin_attempts: 0,
    pin_lockout_until: null,
    pin_locked_at: null,
    site_intelligence_id: 'si1',
    welcome_wizard_seen: false,
    last_saved_at: null,
    submitted_at: null,
    created_at: '2026-01-01T00:00:00Z',
    clients: { client_name: 'Acme', primary_contact_name: null, primary_contact_email: null },
  };
}

function stub(mode: Mode, fail: Fail, status: string) {
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const table = url.pathname.split('/').pop() ?? '';
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const wantsObject = (headers.get('accept') ?? '').includes('vnd.pgrst.object');
    const json = (code: number, body: unknown) =>
      new Response(JSON.stringify(body), { status: code, headers: { 'content-type': 'application/json' } });

    if (table === fail.table && method === fail.method) {
      if (mode === 'network') throw new TypeError('fetch failed');
      return json(500, { code: 'XX000', message: 'boom', details: null, hint: null });
    }
    if (method === 'GET' || method === 'HEAD') {
      if (table === 'onboarding_sessions') return json(200, wantsObject ? sessionRow(status) : [sessionRow(status)]);
      if (wantsObject) return json(406, { code: 'PGRST116', message: 'no rows', details: null, hint: null });
      return json(200, []);
    }
    return json(wantsObject ? 200 : 201, wantsObject ? sessionRow(status) : []);
  }) as typeof fetch;
}

type Handler = (r: NextRequest, ctx?: { params: Promise<{ id: string }> }) => Promise<Response>;
interface Case {
  name: string;
  kind: 'public' | 'admin';
  load: () => Promise<unknown>;
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  body?: Record<string, unknown>;
  bearer?: boolean;
  status?: string;
  fail: Fail;
}

const S = (table: string, method: string): Fail => ({ table, method });
const PUB = '/api/public/onboarding';
const ADM = '/api/admin/onboarding';

const cases: Case[] = [
  { name: 'public session: answers read', kind: 'public', load: () => import('../app/api/public/onboarding/session/route'), method: 'GET', path: `${PUB}/session?token=t`, fail: S('onboarding_answers', 'GET') },
  { name: 'public save-step: answers read', kind: 'public', load: () => import('../app/api/public/onboarding/save-step/route'), method: 'POST', path: `${PUB}/save-step`, body: { token: 't', stepKey: 'k', stepIndex: 0, answers: { a: 1 } }, fail: S('onboarding_answers', 'GET') },
  { name: 'public save-step: answer write', kind: 'public', load: () => import('../app/api/public/onboarding/save-step/route'), method: 'POST', path: `${PUB}/save-step`, body: { token: 't', stepKey: 'k', stepIndex: 0, answers: { a: 1 } }, fail: S('onboarding_answers', 'POST') },
  { name: 'public submit: answers read', kind: 'public', load: () => import('../app/api/public/onboarding/submit/route'), method: 'POST', path: `${PUB}/submit`, body: { token: 't' }, fail: S('onboarding_answers', 'GET') },
  { name: 'public submit: answer write', kind: 'public', load: () => import('../app/api/public/onboarding/submit/route'), method: 'POST', path: `${PUB}/submit`, body: { token: 't' }, fail: S('onboarding_answers', 'POST') },
  { name: 'public submit-feedback: update', kind: 'public', load: () => import('../app/api/public/onboarding/submit-feedback/route'), method: 'POST', path: `${PUB}/submit-feedback`, body: { token: 't', rating: 5 }, fail: S('onboarding_sessions', 'PATCH') },
  { name: 'public mark-welcome-seen: lookup', kind: 'public', load: () => import('../app/api/public/onboarding/mark-welcome-seen/route'), method: 'POST', path: `${PUB}/mark-welcome-seen`, body: { token: 't' }, fail: S('onboarding_sessions', 'GET') },
  { name: 'public mark-welcome-seen: update', kind: 'public', load: () => import('../app/api/public/onboarding/mark-welcome-seen/route'), method: 'POST', path: `${PUB}/mark-welcome-seen`, body: { token: 't' }, fail: S('onboarding_sessions', 'PATCH') },
  { name: 'public verify-pin: lookup', kind: 'public', load: () => import('../app/api/public/onboarding/verify-pin/route'), method: 'POST', path: `${PUB}/verify-pin`, body: { token: 't', pin: '123456' }, fail: S('onboarding_sessions', 'GET') },
  { name: 'public update-access: answers read', kind: 'public', status: 'submitted', load: () => import('../app/api/public/onboarding/update-access/route'), method: 'POST', path: `${PUB}/update-access`, body: { token: 't', answers: { has_youtube: 'no' } }, fail: S('onboarding_answers', 'GET') },
  { name: 'public resubmit: answers read', kind: 'public', status: 'submitted', load: () => import('../app/api/public/onboarding/resubmit/route'), method: 'POST', path: `${PUB}/resubmit`, body: { token: 't' }, fail: S('onboarding_answers', 'GET') },
  { name: 'public site-intelligence status: record read', kind: 'public', load: () => import('../app/api/public/site-intelligence/status/route'), method: 'POST', path: '/api/public/site-intelligence/status', body: { token: 't' }, fail: S('onboarding_site_intelligence', 'GET') },
  { name: 'admin sessions list: sessions read', kind: 'admin', load: () => import('../app/api/admin/onboarding/sessions/route'), method: 'GET', path: `${ADM}/sessions`, fail: S('onboarding_sessions', 'GET') },
  { name: 'admin sessions list: answers read', kind: 'admin', load: () => import('../app/api/admin/onboarding/sessions/route'), method: 'GET', path: `${ADM}/sessions`, fail: S('onboarding_answers', 'GET') },
  { name: 'admin session detail: session read', kind: 'admin', load: () => import('../app/api/admin/onboarding/sessions/[id]/route'), method: 'GET', path: `${ADM}/sessions/s1`, fail: S('onboarding_sessions', 'GET') },
  { name: 'admin session detail: answers read', kind: 'admin', load: () => import('../app/api/admin/onboarding/sessions/[id]/route'), method: 'GET', path: `${ADM}/sessions/s1`, fail: S('onboarding_answers', 'GET') },
  { name: 'admin session delete: answers delete', kind: 'admin', load: () => import('../app/api/admin/onboarding/sessions/[id]/route'), method: 'DELETE', path: `${ADM}/sessions/s1`, fail: S('onboarding_answers', 'DELETE') },
  { name: 'admin am-link: lookup', kind: 'admin', bearer: true, load: () => import('../app/api/admin/onboarding/sessions/[id]/am-link/route'), method: 'POST', path: `${ADM}/sessions/s1/am-link`, fail: S('onboarding_sessions', 'GET') },
  { name: 'admin regenerate-pin: lookup', kind: 'admin', bearer: true, load: () => import('../app/api/admin/onboarding/sessions/[id]/regenerate-pin/route'), method: 'POST', path: `${ADM}/sessions/s1/regenerate-pin`, fail: S('onboarding_sessions', 'GET') },
  { name: 'admin regenerate-pin: update', kind: 'admin', bearer: true, load: () => import('../app/api/admin/onboarding/sessions/[id]/regenerate-pin/route'), method: 'POST', path: `${ADM}/sessions/s1/regenerate-pin`, fail: S('onboarding_sessions', 'PATCH') },
  { name: 'admin unlock: lookup', kind: 'admin', bearer: true, load: () => import('../app/api/admin/onboarding/sessions/[id]/unlock/route'), method: 'POST', path: `${ADM}/sessions/s1/unlock`, fail: S('onboarding_sessions', 'GET') },
  { name: 'admin refire-bridge: lookup', kind: 'admin', bearer: true, load: () => import('../app/api/admin/onboarding/sessions/[id]/refire-bridge/route'), method: 'POST', path: `${ADM}/sessions/s1/refire-bridge`, fail: S('onboarding_sessions', 'GET') },
  { name: 'admin create: session insert', kind: 'admin', load: () => import('../app/api/admin/onboarding/create/route'), method: 'POST', path: `${ADM}/create`, body: { clientName: 'Acme', accountManager: 'Sam', vertical: 'law_firm' }, fail: S('onboarding_sessions', 'POST') },
  { name: 'admin site-intelligence status: record read', kind: 'admin', load: () => import('../app/api/admin/site-intelligence/status/route'), method: 'GET', path: '/api/admin/site-intelligence/status?id=x', fail: S('onboarding_site_intelligence', 'GET') },
  { name: 'admin site-intelligence link: record read', kind: 'admin', load: () => import('../app/api/admin/site-intelligence/link/route'), method: 'POST', path: '/api/admin/site-intelligence/link', body: { sessionId: 's1', siteIntelligenceId: 'si1' }, fail: S('onboarding_site_intelligence', 'GET') },
  { name: 'admin site-intelligence analyze: record insert', kind: 'admin', load: () => import('../app/api/admin/site-intelligence/analyze/route'), method: 'POST', path: '/api/admin/site-intelligence/analyze', body: { websiteUrl: 'https://example.com' }, fail: S('onboarding_site_intelligence', 'POST') },
  { name: 'admin test-sessions list: clients read', kind: 'admin', bearer: true, load: () => import('../app/api/admin/test-sessions/route'), method: 'GET', path: '/api/admin/test-sessions', fail: S('clients', 'GET') },
  { name: 'admin scan-canary: record insert', kind: 'admin', bearer: true, load: () => import('../app/api/admin/scan-canary/route'), method: 'POST', path: '/api/admin/scan-canary', fail: S('onboarding_site_intelligence', 'POST') },
];

function byName(name: string): Case {
  const found = cases.find((c) => c.name === name);
  assert.ok(found, name);
  return found;
}

function request(c: Case) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (c.bearer) headers.authorization = 'Bearer test-bearer';
  return new NextRequest(`http://localhost${c.path}`, {
    method: c.method,
    headers,
    ...(c.body ? { body: JSON.stringify(c.body) } : {}),
  });
}

async function call(c: Case) {
  const mod = (await c.load()) as Record<string, Handler>;
  return mod[c.method](request(c), { params: Promise.resolve({ id: 's1' }) });
}

async function run() {
  console.error = () => {};
  console.warn = () => {};

  // The shared helper.
  assert.equal(isNoRowError({ code: 'PGRST116' }), true);
  assert.equal(isNoRowError({ code: '42501' }), false);
  assert.equal(isDatabaseFailure(new DatabaseError('x')), true, 'DatabaseError');
  assert.equal(isDatabaseFailure({ code: '42501', message: 'm', details: null, hint: null }), true, 'a PostgREST error object');
  assert.equal(isDatabaseFailure(new TypeError('fetch failed')), true, 'a dropped connection');
  assert.equal(isDatabaseFailure(new Error('Missing Supabase environment variables')), true, 'missing Supabase config');
  assert.equal(isDatabaseFailure(new Error('Invalid request')), false, 'an ordinary error is not a database failure');
  assert.equal(isDatabaseFailure(new TypeError("Cannot read properties of undefined (reading 'x')")), false, 'a bug is not a database failure');
  assert.equal(isDatabaseFailure(null), false);
  const sample = databaseUnavailable();
  assert.equal(sample.status, 503);
  assert.ok(Number(sample.headers.get('retry-after')) > 0, 'carries a Retry-After hint');
  assert.deepEqual(await sample.json(), { error: 'Service temporarily unavailable', code: 'database_unavailable' });

  // Every case, both kinds of failure.
  for (const c of cases) {
    for (const mode of ['http-error', 'network'] as const) {
      stub(mode, c.fail, c.status ?? 'in_progress');
      const res = await call(c);
      assert.equal(res.status, 503, `${c.name} (${mode}): expected 503, got ${res.status}`);
      assert.ok(Number(res.headers.get('retry-after')) > 0, `${c.name} (${mode}): Retry-After`);
      const body = (await res.json()) as { error?: unknown; code?: unknown };
      assert.equal(typeof body.error, 'string', `${c.name} (${mode}): body.error`);
      assert.equal(typeof body.code, 'string', `${c.name} (${mode}): body.code`);
    }
  }

  // Not a database failure: bad input and unknown rows keep their statuses.
  stub('http-error', S('none', 'GET'), 'in_progress');
  const badPin = await call({ ...byName('public verify-pin: lookup'), body: { token: 't', pin: 'abc' } });
  assert.equal(badPin.status, 400, 'verify-pin: bad input stays 400');
  const noBody = await call({ ...byName('public submit-feedback: update'), body: { token: 't', rating: 9 } });
  assert.equal(noBody.status, 400, 'submit-feedback: bad input stays 400');
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ code: 'PGRST116', message: 'no rows', details: null, hint: null }), {
      status: 406,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
  for (const [name, expected] of [['public mark-welcome-seen: lookup', 404], ['public verify-pin: lookup', 401], ['admin unlock: lookup', 404]] as const) {
    const res = await call(byName(name));
    assert.equal(res.status, expected, `${name}: an unknown row is not a database failure (got ${res.status})`);
  }

  globalThis.fetch = realFetch;
  console.error = realError;
  console.warn = realWarn;
  console.log(`database-failure-503: ${cases.length} cases x 2 failure modes, all passed`);
}

run().catch((e) => {
  console.error = realError;
  console.error(e);
  process.exit(1);
});
