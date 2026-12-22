// Run: npx tsx src/__tests__/db-failure-matrix.test.ts (also collected by `npm test`)
//
// Systematic fault injection. For every route handler and server action, the
// happy-path request is driven against an in-memory PostgREST fake that FAILS
// DATABASE CALL #k, for every k from 1 to the number of calls on that path,
// once as an HTTP error and once as a dropped connection. Every run must
//   1. answer 503 (routes) or { ok:false, error: DATABASE_UNAVAILABLE_MESSAGE }
//      (server actions), unless the failing call is on the QUIET allowlist;
//   2. leave the stored data unchanged when no write had happened before call k;
//   3. converge: repeating the same request with no fault ends in exactly the
//      state a single clean run ends in (so a 503 retry never leaves published
//      answers and drafts inconsistent).
// Work the route hands to after() runs too, and its calls are failed the same
// way. A failed after() call cannot change the response, so instead it must
//   4. leave no scan record queued or running, and end either in the clean-run
//      state (a retry absorbed it) or with an error-level log that names the
//      session or record.
// Calls that retry once (ABSORBED) are failed once (the clean outcome is
// expected) and twice in a row (the response is unchanged and the failure is
// logged).

import { AsyncLocalStorage } from 'node:async_hooks';
(globalThis as unknown as { AsyncLocalStorage?: unknown }).AsyncLocalStorage ??= AsyncLocalStorage;

process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://supabase.test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test-key';
process.env.SHARED_INTEGRATION_BEARER_TOKEN = 'test-bearer';
process.env.ADMIN_PASSWORD = 'pw';
process.env.ADMIN_SESSION_SECRET = 'secret';
process.env.FIRECRAWL_API_KEY = 'fc-test-key-not-real';
process.env.PIN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
delete process.env.WAPPALYZER_API_KEY;
delete process.env.BUILTWITH_API_KEY;
delete process.env.PAGESPEED_API_KEY;
process.env.GOOGLE_SHEETS_CLIENT_EMAIL = 'matrix@example.invalid';
process.env.GOOGLE_SHEETS_PRIVATE_KEY = 'not-a-real-key';
process.env.EXPORT_SHEET_ID = 'sheet-matrix';

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as dns } from 'node:dns';

/* eslint-disable @typescript-eslint/no-explicit-any */
let NextRequest: any;
let DATABASE_UNAVAILABLE_MESSAGE = '';
type Row = Record<string, unknown>;
type Tables = Record<string, Row[]>;

const realFetch = globalThis.fetch;
const realError = console.error;
const realWarn = console.warn;

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));

// ---------------------------------------------------------------------------
// In-memory PostgREST.
// ---------------------------------------------------------------------------
interface Call {
  n: number;
  table: string;
  method: string;
  select: string;
  phase: 'request' | 'after';
  /** Which time this table/method/select was called in the run (1 = first). */
  occ?: number;
}

const db: {
  tables: Tables; calls: Call[]; failAt: number | null; failSpan: number; mode: 'http' | 'network'; seq: number;
  phase: 'request' | 'after'; fk: 'cascade' | 'restrict';
} = {
  tables: {},
  calls: [],
  failAt: null,
  failSpan: 1,
  mode: 'http',
  seq: 0,
  phase: 'request',
  fk: 'cascade',
};

function matches(row: Row, params: URLSearchParams): boolean {
  for (const [key, raw] of params.entries()) {
    if (['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'].includes(key)) continue;
    const dot = raw.indexOf('.');
    const op = raw.slice(0, dot);
    const val = raw.slice(dot + 1);
    const cell = row[key];
    const s = cell === null || cell === undefined ? null : String(cell);
    if (op === 'eq') { if (s !== val) return false; }
    else if (op === 'neq') { if (s === val) return false; }
    else if (op === 'in') {
      const list = val.replace(/^\(|\)$/g, '').split(',').map((x) => x.replace(/^"|"$/g, ''));
      if (s === null || !list.includes(s)) return false;
    }
    else if (op === 'gte') { if (s === null || s < val) return false; }
    else if (op === 'like') { if (s === null || !new RegExp('^' + val.replace(/%/g, '.*') + '$').test(s)) return false; }
    else if (op === 'is') { if (val === 'null' ? s !== null : s === null) return false; }
    else throw new Error(`fake PostgREST: unsupported filter ${key}=${raw}`);
  }
  return true;
}

function respond(code: number, body: unknown, extra: Record<string, string> = {}) {
  return new Response(body === null ? null : JSON.stringify(body), {
    status: code,
    headers: { 'content-type': 'application/json', ...extra },
  });
}

async function postgrest(url: URL, init?: RequestInit): Promise<Response> {
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers = new Headers(init?.headers);
  const wantsObject = (headers.get('accept') ?? '').includes('vnd.pgrst.object');
  const prefer = headers.get('prefer') ?? '';
  const parts = url.pathname.replace('/rest/v1/', '').split('/');
  const isRpc = parts[0] === 'rpc';
  const table = isRpc ? `rpc:${parts[1]}` : parts[0];

  db.calls.push({ n: db.calls.length + 1, table, method, select: url.searchParams.get('select') ?? '', phase: db.phase });
  if (db.failAt !== null && db.calls.length >= db.failAt && db.calls.length < db.failAt + db.failSpan) {
    if (db.mode === 'network') throw new TypeError('fetch failed');
    return respond(500, { code: 'XX000', message: 'injected failure', details: null, hint: null });
  }

  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  if (isRpc) {
    const versions = (db.tables.onboarding_versions ??= []);
    const sessionId = String(body.p_session_id);
    const version = versions.filter((v) => v.session_id === sessionId).length + 1;
    const snapshot: Row = {};
    for (const a of db.tables.onboarding_answers ?? []) if (a.session_id === sessionId) snapshot[String(a.step_key)] = a.answers;
    versions.push({ session_id: sessionId, version, kind: body.p_kind, snapshot });
    return respond(200, version);
  }
  const rows = (db.tables[table] ??= []);

  const decorate = (r: Row): Row => {
    if (table === 'onboarding_sessions' && (url.searchParams.get('select') ?? '').includes('clients')) {
      const c = (db.tables.clients ?? []).find((x) => x.id === r.client_id);
      return { ...r, clients: c ?? null };
    }
    return r;
  };

  if (method === 'GET' || method === 'HEAD') {
    let found = rows.filter((r) => matches(r, url.searchParams)).map(decorate);
    const order = url.searchParams.get('order');
    if (order) {
      const [col, dir] = order.split('.');
      found = [...found].sort((a, b) => (Number(a[col]) - Number(b[col])) * (dir === 'desc' ? -1 : 1));
    }
    const limit = url.searchParams.get('limit');
    if (limit) found = found.slice(0, Number(limit));
    if (method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-range': `*/${found.length}` } });
    if (wantsObject) {
      return found.length === 1
        ? respond(200, clone(found[0]))
        : respond(406, { code: 'PGRST116', message: 'no rows', details: null, hint: null });
    }
    return respond(200, clone(found));
  }

  if (method === 'POST') {
    const incoming: Row[] = Array.isArray(body) ? body : [body];
    const conflict = url.searchParams.get('on_conflict')?.split(',');
    const out: Row[] = [];
    for (const r of incoming) {
      const existing = conflict ? rows.find((x) => conflict.every((c) => x[c] === r[c])) : undefined;
      if (existing) {
        Object.assign(existing, clone(r));
        out.push(existing);
      } else {
        const fresh = { ...clone(r) };
        if (fresh.id === undefined && table !== 'onboarding_answers' && table !== 'onboarding_answer_drafts') fresh.id = `gen-${++db.seq}`;
        rows.push(fresh);
        out.push(fresh);
      }
    }
    if (prefer.includes('return=representation')) return respond(201, wantsObject ? clone(out[0]) : clone(out));
    return new Response(null, { status: 201 });
  }

  if (method === 'PATCH') {
    const patch = body as Row;
    const hit = rows.filter((r) => matches(r, url.searchParams));
    hit.forEach((r) => Object.assign(r, clone(patch)));
    if (prefer.includes('return=representation')) return respond(200, wantsObject ? clone(hit[0]) : clone(hit));
    return new Response(null, { status: 204 });
  }

  if (method === 'DELETE') {
    const doomed = rows.filter((r) => matches(r, url.searchParams));
    if (table === 'clients' && doomed.length > 0) {
      const ids = new Set(doomed.map((c) => c.id));
      const children = (db.tables.onboarding_sessions ?? []).filter((s) => ids.has(s.client_id));
      if (db.fk === 'restrict' && children.length > 0) {
        return respond(409, { code: '23503', message: 'update or delete on table "clients" violates foreign key constraint', details: null, hint: null });
      }
      if (db.fk === 'cascade') {
        const dead = new Set(children.map((s) => s.id));
        db.tables.onboarding_sessions = (db.tables.onboarding_sessions ?? []).filter((s) => !dead.has(s.id));
        for (const t of ['onboarding_answers', 'onboarding_answer_drafts']) {
          db.tables[t] = (db.tables[t] ?? []).filter((r) => !dead.has(r.session_id));
        }
      }
    }
    db.tables[table] = rows.filter((r) => !doomed.includes(r));
    return new Response(null, { status: 204 });
  }
  throw new Error(`fake PostgREST: unsupported ${method}`);
}

const FIRECRAWL_MD =
  '# Cellino Law\n\nWe fight for injured people across Northern California. Cellino Law is a Sacramento personal injury firm that represents people hurt in car accidents and truck accidents, and families dealing with a wrongful death. ' +
  'Our offices serve Sacramento and Fresno. Call (916) 555-0123 or email info@cellinolaw.com for a free consultation about your case, and we will explain every option available to you.';

globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.origin === 'http://supabase.test') {
    if (url.pathname.startsWith('/storage/v1/object/sign/')) {
      db.calls.push({ n: db.calls.length + 1, table: 'storage:sign', method: 'POST', select: '', phase: db.phase });
      if (db.failAt !== null && db.calls.length >= db.failAt && db.calls.length < db.failAt + db.failSpan) {
        if (db.mode === 'network') throw new TypeError('fetch failed');
        return respond(500, { statusCode: '500', error: 'Internal', message: 'injected failure' });
      }
      return respond(200, { signedURL: `${url.pathname.replace('/storage/v1', '')}?token=t` });
    }
    return postgrest(url, init);
  }
  if (url.origin === 'https://workbooks.clixsy.co') return respond(200, { action: 'created' });
  if (url.hostname.endsWith('firecrawl.dev')) {
    if (url.pathname.endsWith('/v2/map')) return respond(200, { success: true, links: [] });
    return respond(200, {
      success: true,
      data: {
        markdown: FIRECRAWL_MD,
        rawHtml: '<html><head><title>Cellino Law</title></head><body><h1>Cellino Law</h1></body></html>',
        links: [],
        json: { business_name: 'Cellino Law', primary_services: ['Car Accident Law'], locations_cities: ['Sacramento'] },
        metadata: { title: 'Cellino Law | Personal Injury Attorneys in Sacramento, CA', ogSiteName: 'Cellino Law', sourceURL: 'https://www.cellinolaw.com', statusCode: 200 },
      },
    });
  }
  throw new TypeError(`unexpected outbound fetch in the matrix: ${url.href}`);
}) as typeof fetch;

// ---------------------------------------------------------------------------
// Request scope: after() and cookies().
// ---------------------------------------------------------------------------
/* eslint-disable @typescript-eslint/no-explicit-any */
let workAsyncStorage: any;
let workUnitAsyncStorage: any;
let RequestCookiesCtor: any;

const pendingAfter: Array<() => Promise<unknown>> = [];

function inScope<T>(fn: () => Promise<T>): Promise<T> {
  const cookieHeader = `admin_token=${createHash('sha256').update('pw:secret').digest('hex')}`;
  const cookies = new RequestCookiesCtor(new Headers({ cookie: cookieHeader }));
  const store = {
    afterContext: {
      after: (task: unknown) => {
        pendingAfter.push(typeof task === 'function' ? (task as () => Promise<unknown>) : () => Promise.resolve(task));
      },
    },
  };
  const unit = { type: 'request', phase: 'action', cookies, headers: new Headers({ cookie: cookieHeader }), mutableCookies: cookies, userspaceMutableCookies: cookies, implicitTags: { tags: [], expirationsByCacheKind: new Map() }, rootParams: {}, url: { pathname: '/', search: '' } };
  return workAsyncStorage.run(store, () => workUnitAsyncStorage.run(unit, fn));
}

// ---------------------------------------------------------------------------
// Seed data.
// ---------------------------------------------------------------------------
const SESSION = 's1';
const CLIENT = 'c1';

function session(status: string, extra: Row = {}): Row {
  return {
    id: SESSION, agency_id: 'a1', client_id: CLIENT, token: 't', status, flow_version: 'v2', current_step: 1,
    vertical: 'law_firm', pin_hash: null, pin_attempts: 0, pin_lockout_until: null, pin_locked_at: null,
    site_intelligence_id: null, welcome_wizard_seen: false, last_saved_at: null, submitted_at: null,
    created_at: '2026-01-01T00:00:00Z', ...extra,
  };
}

const PRIMARY = { website_url: 'https://x.example', main_contact_name: 'Pat Smith', main_contact_title: 'Owner', main_contact_email: 'pat@example.com', main_contact_phone: '555-0100' };

function base(status: string, extra: Row = {}): Tables {
  return {
    agency_accounts: [{ id: '00000000-0000-0000-0000-000000000001', agency_name: 'Admin Agency' }],
    clients: [{ id: CLIENT, agency_id: 'a1', client_name: 'Acme', workbook_id: 'wb1', primary_contact_name: null, primary_contact_email: null }],
    onboarding_sessions: [session(status, extra)],
    onboarding_answers: [
      { session_id: SESSION, step_key: 'primary_contact', answers: PRIMARY, completed: true, updated_at: '2026-01-01T00:00:00Z' },
      { session_id: SESSION, step_key: 'submit', answers: {}, completed: true, updated_at: '2026-01-01T00:00:00Z' },
      { session_id: SESSION, step_key: 'seo_targeting', answers: { has_gbp: 'no' }, completed: false, updated_at: '2026-01-01T00:00:00Z' },
      { session_id: SESSION, step_key: 'access_checklist', answers: { has_youtube: 'no' }, completed: true, updated_at: '2026-01-01T00:00:00Z' },
    ],
    onboarding_answer_drafts: [],
    onboarding_versions: [{ session_id: SESSION, version: 1, kind: 'submission', snapshot: { primary_contact: PRIMARY } }],
    onboarding_audit_events: [],
    onboarding_site_intelligence: [
      { id: 'si-done', website_url: 'https://example.com/', status: 'completed', prefill_map: {}, question_overrides: {}, branding: {}, insights: {} },
      { id: 'si-failed', website_url: 'https://example.com/', status: 'failed', prefill_map: {}, question_overrides: {}, branding: {}, insights: {} },
      { id: 'si-running', website_url: 'https://example.com/', status: 'running', prefill_map: null, question_overrides: null, branding: null, insights: null },
    ],
  };
}

// ---------------------------------------------------------------------------
// Scenarios.
// ---------------------------------------------------------------------------
type Handler = (r: any, ctx?: { params: Promise<{ id: string }> }) => Promise<Response>;

interface Scenario {
  name: string;
  kind: 'route' | 'action';
  seed: () => Tables;
  /** Route scenarios return the Response; action scenarios return the action result. */
  run: () => Promise<{ status: number; body: unknown } | { ok: boolean; error?: string }>;
  /** Status of a clean run (default 200). */
  okStatus?: number;
  /** Skip the retry-convergence check, with the reason. */
  noConverge?: string;
  /** Foreign-key behaviour of the fake for clients -> onboarding_sessions. */
  fk?: 'cascade' | 'restrict';
  /** The path must make no database call at all (it has no failure mode to inject). */
  expectNoDb?: string;
  /** The failing call does not stop the writes of work running beside it; skips the unchanged-data check, with the reason. */
  parallelWrites?: string;
  /** A route with its own 503 body shape says what it is. Default: { error, code }. */
  errorBody?: (b: any) => boolean;
  /** Checks the end state of the clean run. */
  verify?: (tables: Tables) => void;
}

const PUB = 'http://localhost/api/public/onboarding';
const ADM = 'http://localhost/api/admin';
const json = (url: string, method: string, body?: unknown, bearer = false): any =>
  new NextRequest(url, {
    method,
    headers: { 'content-type': 'application/json', ...(bearer ? { authorization: 'Bearer test-bearer' } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

async function route(load: () => Promise<unknown>, method: string, req: any) {
  const mod = (await load()) as Record<string, Handler>;
  pendingAfter.length = 0;
  db.phase = 'request';
  const res = await inScope(() => mod[method](req, { params: Promise.resolve({ id: SESSION }) }));
  let body: unknown = null;
  try { body = await res.clone().json(); } catch { /* empty body */ }
  // Work the route handed to after(): it runs once the response is out.
  db.phase = 'after';
  let afterError: unknown = null;
  for (let i = 0; i < pendingAfter.length; i++) {
    try { await inScope(() => pendingAfter[i]()); } catch (err) { afterError = err; }
  }
  db.phase = 'request';
  return { status: res.status, body, retryAfter: res.headers.get('retry-after'), afterError };
}

let PIN_HASH = '';
let PIN_ENVELOPE = '';
const PIN_SESSION = '3f2c1b9a-0000-4000-8000-000000000001';
const retarget = (tables: Tables, to: string): Tables => JSON.parse(JSON.stringify(tables).replaceAll(`"${SESSION}"`, `"${to}"`));

const DRAFT = { session_id: SESSION, step_key: 'primary_contact', answers: { ...PRIMARY, main_contact_name: 'Pat Changed', website_url: 'https://new.example' }, answer_sources: {}, updated_at: '2026-02-01T00:00:00Z' };
const GBP_URL = [{ url: 'https://maps.google.com/?cid=1' }];

const scenarios: Scenario[] = [
  { name: 'public session GET (in progress)', kind: 'route', seed: () => base('in_progress'),
    run: () => route(() => import('../app/api/public/onboarding/session/route'), 'GET', new NextRequest(`${PUB}/session?token=t`)) },
  { name: 'public session GET (logo and a scan still running)', kind: 'route', seed: () => base('in_progress', { logo_path: 's1/logo.png', site_intelligence_id: 'si-running' }),
    run: () => route(() => import('../app/api/public/onboarding/session/route'), 'GET', new NextRequest(`${PUB}/session?token=t`)) },
  { name: 'public session GET (submitted, with drafts)', kind: 'route', seed: () => ({ ...base('submitted'), onboarding_answer_drafts: [clone(DRAFT)] }),
    run: () => route(() => import('../app/api/public/onboarding/session/route'), 'GET', new NextRequest(`${PUB}/session?token=t`)) },
  { name: 'public save-step (completed step moves forward)', kind: 'route', seed: () => base('in_progress', { current_step: 0 }),
    run: () => route(() => import('../app/api/public/onboarding/save-step/route'), 'POST', json(`${PUB}/save-step`, 'POST', { token: 't', stepKey: 'primary_contact', stepIndex: 0, answers: PRIMARY, completed: false })) },
  { name: 'public save-step (advances the step)', kind: 'route', seed: () => base('in_progress', { current_step: 0 }),
    run: () => route(() => import('../app/api/public/onboarding/save-step/route'), 'POST', json(`${PUB}/save-step`, 'POST', { token: 't', stepKey: 'submit', stepIndex: 0, answers: { done: true }, completed: true })) },
  { name: 'public save-step (edit after submit)', kind: 'route', seed: () => ({ ...base('submitted'), onboarding_answer_drafts: [clone(DRAFT)] }),
    run: () => route(() => import('../app/api/public/onboarding/save-step/route'), 'POST', json(`${PUB}/save-step`, 'POST', { token: 't', stepKey: 'primary_contact', stepIndex: 0, answers: { ...PRIMARY, main_contact_phone: '555-0199' }, completed: false })) },
  { name: 'public submit', kind: 'route', seed: () => base('in_progress'),
    run: () => route(() => import('../app/api/public/onboarding/submit/route'), 'POST', json(`${PUB}/submit`, 'POST', { token: 't' })) },
  { name: 'public submit-feedback', kind: 'route', seed: () => base('submitted'),
    run: () => route(() => import('../app/api/public/onboarding/submit-feedback/route'), 'POST', json(`${PUB}/submit-feedback`, 'POST', { token: 't', rating: 4 })) },
  { name: 'public mark-welcome-seen', kind: 'route', seed: () => base('in_progress'),
    run: () => route(() => import('../app/api/public/onboarding/mark-welcome-seen/route'), 'POST', json(`${PUB}/mark-welcome-seen`, 'POST', { token: 't' })) },
  { name: 'public verify-pin (no PIN set)', kind: 'route', seed: () => base('in_progress'), okStatus: 200,
    run: () => route(() => import('../app/api/public/onboarding/verify-pin/route'), 'POST', json(`${PUB}/verify-pin`, 'POST', { token: 't', pin: '123456' })) },
  { name: 'public verify-pin (wrong PIN: the attempt is counted)', kind: 'route', seed: () => base('in_progress', { pin_hash: PIN_HASH, pin_attempts: 1 }), okStatus: 401,
    run: () => route(() => import('../app/api/public/onboarding/verify-pin/route'), 'POST', json(`${PUB}/verify-pin`, 'POST', { token: 't', pin: '123456' })),
    verify: (t) => assert.equal(t.onboarding_sessions[0].pin_attempts, 2, 'the wrong attempt is stored') },
  { name: 'public verify-pin (the attempt that locks the link)', kind: 'route', seed: () => base('in_progress', { pin_hash: PIN_HASH, pin_attempts: 9 }), okStatus: 423,
    run: () => route(() => import('../app/api/public/onboarding/verify-pin/route'), 'POST', json(`${PUB}/verify-pin`, 'POST', { token: 't', pin: '123456' })),
    verify: (t) => assert.ok(t.onboarding_sessions[0].pin_locked_at, 'the lock is stored') },
  { name: 'public verify-pin (right PIN resets the counter)', kind: 'route', seed: () => base('in_progress', { pin_hash: PIN_HASH, pin_attempts: 3 }), okStatus: 200,
    run: () => route(() => import('../app/api/public/onboarding/verify-pin/route'), 'POST', json(`${PUB}/verify-pin`, 'POST', { token: 't', pin: '654321' })),
    verify: (t) => assert.equal(t.onboarding_sessions[0].pin_attempts, 0, 'the counter is reset') },
  { name: 'public update-access (with an open draft)', kind: 'route',
    seed: () => ({ ...base('submitted'), onboarding_answer_drafts: [{ session_id: SESSION, step_key: 'access_checklist', answers: { has_youtube: 'no' }, answer_sources: {}, updated_at: '2026-02-01T00:00:00Z' }] }),
    run: () => route(() => import('../app/api/public/onboarding/update-access/route'), 'POST', json(`${PUB}/update-access`, 'POST', { token: 't', answers: { has_youtube: 'yes' } })) },
  { name: 'public resubmit (with drafts)', kind: 'route', seed: () => ({ ...base('submitted'), onboarding_answer_drafts: [clone(DRAFT)] }),
    run: () => route(() => import('../app/api/public/onboarding/resubmit/route'), 'POST', json(`${PUB}/resubmit`, 'POST', { token: 't' })) },
  { name: 'public resubmit (staff edit conflicts with the client draft)', kind: 'route',
    seed: () => {
      const t: Tables = { ...base('submitted'), onboarding_answer_drafts: [{ ...clone(DRAFT), answers: { ...PRIMARY, main_contact_title: 'Client Title' } }] };
      t.onboarding_answers[0].answers = { ...PRIMARY, main_contact_title: 'Staff Title' };
      return t;
    },
    run: () => route(() => import('../app/api/public/onboarding/resubmit/route'), 'POST', json(`${PUB}/resubmit`, 'POST', { token: 't' })) },
  { name: 'public resubmit (no submission version to compare with)', kind: 'route', seed: () => ({ ...base('submitted'), onboarding_versions: [], onboarding_answer_drafts: [clone(DRAFT)] }),
    run: () => route(() => import('../app/api/public/onboarding/resubmit/route'), 'POST', json(`${PUB}/resubmit`, 'POST', { token: 't' })),
    verify: (t) => assert.equal((t.onboarding_versions ?? []).length, 2, 'a base version is written before the resubmission version') },
  { name: 'public site-intelligence analyze (new scan, seeded failed link)', kind: 'route', seed: () => base('in_progress', { site_intelligence_id: 'si-failed' }), noConverge: 'a repeat after a failure can create a second scan record, as the record id is generated',
    run: () => route(() => import('../app/api/public/site-intelligence/analyze/route'), 'POST', json('http://localhost/api/public/site-intelligence/analyze', 'POST', { token: 't', websiteUrl: 'https://example.com' })) },
  { name: 'public site-intelligence status', kind: 'route', seed: () => base('in_progress', { site_intelligence_id: 'si-done' }),
    run: () => route(() => import('../app/api/public/site-intelligence/status/route'), 'POST', json('http://localhost/api/public/site-intelligence/status', 'POST', { token: 't' })) },
  { name: 'public site-intelligence analyze (reuses the linked scan)', kind: 'route', seed: () => base('in_progress', { site_intelligence_id: 'si-done' }),
    run: () => route(() => import('../app/api/public/site-intelligence/analyze/route'), 'POST', json('http://localhost/api/public/site-intelligence/analyze', 'POST', { token: 't', websiteUrl: 'https://example.com' })) },
  { name: 'admin sessions list', kind: 'route', seed: () => base('submitted'),
    run: () => route(() => import('../app/api/admin/onboarding/sessions/route'), 'GET', json(`${ADM}/onboarding/sessions`, 'GET')) },
  { name: 'admin session detail GET', kind: 'route', seed: () => base('submitted'),
    run: () => route(() => import('../app/api/admin/onboarding/sessions/[id]/route'), 'GET', json(`${ADM}/onboarding/sessions/s1`, 'GET')) },
  { name: 'admin session DELETE', kind: 'route', seed: () => base('submitted'),
    run: () => route(() => import('../app/api/admin/onboarding/sessions/[id]/route'), 'DELETE', json(`${ADM}/onboarding/sessions/s1`, 'DELETE')),
    verify: (t) => { assert.equal(t.onboarding_sessions.length, 0); assert.equal(t.clients.length, 0, 'the client goes with its only session'); } },
  { name: 'admin session DELETE (the client has another session)', kind: 'route',
    seed: () => { const b = base('submitted'); b.onboarding_sessions.push(session('submitted', { id: 's2', token: 't2' })); return b; },
    run: () => route(() => import('../app/api/admin/onboarding/sessions/[id]/route'), 'DELETE', json(`${ADM}/onboarding/sessions/s1`, 'DELETE')),
    verify: (t) => { assert.deepEqual(t.onboarding_sessions.map((s) => s.id), ['s2'], 'the other session stays'); assert.equal(t.clients.length, 1, 'and so does the client'); } },
  { name: 'admin session DELETE (foreign key without cascade)', kind: 'route', fk: 'restrict', seed: () => base('submitted'),
    noConverge: 'only for a database whose foreign key does not cascade (migration 001 declares it does): a failure after the session row is deleted leaves the client row, and a retry answers 404 for the session; the log names the client id',
    run: () => route(() => import('../app/api/admin/onboarding/sessions/[id]/route'), 'DELETE', json(`${ADM}/onboarding/sessions/s1`, 'DELETE')),
    verify: (t) => { assert.equal(t.onboarding_sessions.length, 0); assert.equal(t.clients.length, 0); } },
  { name: 'admin am-link', kind: 'route', seed: () => base('submitted'),
    run: () => route(() => import('../app/api/admin/onboarding/sessions/[id]/am-link/route'), 'POST', json(`${ADM}/onboarding/sessions/s1/am-link`, 'POST', undefined, true)) },
  { name: 'admin regenerate-pin', kind: 'route', seed: () => base('submitted', { pin_hash: 'x' }), noConverge: 'each run mints a new random PIN',
    run: () => route(() => import('../app/api/admin/onboarding/sessions/[id]/regenerate-pin/route'), 'POST', json(`${ADM}/onboarding/sessions/s1/regenerate-pin`, 'POST', undefined, true)) },
  { name: 'admin unlock', kind: 'route', seed: () => base('submitted', { pin_hash: 'x', pin_attempts: 3 }),
    run: () => route(() => import('../app/api/admin/onboarding/sessions/[id]/unlock/route'), 'POST', json(`${ADM}/onboarding/sessions/s1/unlock`, 'POST', undefined, true)) },
  { name: 'admin refire-bridge', kind: 'route', seed: () => base('submitted'), okStatus: 502, parallelWrites: 'the bridge and the sheet export run side by side; the sheet export seed write is idempotent and lands while the other half fails',
    // The Sheets half cannot reach Google here (the key is not a real key), so a clean run answers 502 with
    // ok:false for that half; every database failure still has to be a 503.
    run: () => route(() => import('../app/api/admin/onboarding/sessions/[id]/refire-bridge/route'), 'POST', json(`${ADM}/onboarding/sessions/s1/refire-bridge`, 'POST', undefined, true)) },
  { name: 'admin create (adopts an existing client)', kind: 'route', seed: () => ({ ...base('submitted'), onboarding_sessions: [] }), noConverge: 'a repeat of create answers 409 session_already_exists once the session row exists; the 503 runs are asserted not to have created one half-way except by the documented idempotent client adoption',
    run: () => route(() => import('../app/api/admin/onboarding/create/route'), 'POST', json(`${ADM}/onboarding/create`, 'POST', { clientName: 'Acme', accountManager: 'Sam', vertical: 'law_firm', workbookId: 'wb1' })) },
  { name: 'admin site-intelligence status', kind: 'route', seed: () => base('submitted'),
    run: () => route(() => import('../app/api/admin/site-intelligence/status/route'), 'GET', json(`${ADM}/site-intelligence/status?id=si-done`, 'GET')) },
  { name: 'admin site-intelligence link', kind: 'route', seed: () => base('submitted'),
    run: () => route(() => import('../app/api/admin/site-intelligence/link/route'), 'POST', json(`${ADM}/site-intelligence/link`, 'POST', { sessionId: SESSION, siteIntelligenceId: 'si-done' })) },
  { name: 'admin site-intelligence analyze (reuses the linked scan)', kind: 'route', seed: () => base('submitted', { site_intelligence_id: 'si-done' }),
    run: () => route(() => import('../app/api/admin/site-intelligence/analyze/route'), 'POST', json(`${ADM}/site-intelligence/analyze`, 'POST', { websiteUrl: 'https://example.com', sessionId: SESSION })) },
  { name: 'admin site-intelligence analyze (new scan)', kind: 'route', seed: () => base('submitted'), noConverge: 'a second run creates a second scan record only when the first request failed before reuse could apply, and the record id is generated',
    run: () => route(() => import('../app/api/admin/site-intelligence/analyze/route'), 'POST', json(`${ADM}/site-intelligence/analyze`, 'POST', { websiteUrl: 'https://example.com', sessionId: SESSION })) },
  { name: 'admin site-intelligence analyze (new scan, seeded failed link)', kind: 'route', seed: () => base('submitted', { site_intelligence_id: 'si-failed' }), noConverge: 'a repeat after a failure can create a second scan record, as the record id is generated',
    run: () => route(() => import('../app/api/admin/site-intelligence/analyze/route'), 'POST', json(`${ADM}/site-intelligence/analyze`, 'POST', { websiteUrl: 'https://example.com', sessionId: SESSION })) },
  { name: 'admin scan-canary', kind: 'route', seed: () => base('submitted'), noConverge: 'the canary creates and deletes its own record, whose id is generated',
    run: () => route(() => import('../app/api/admin/scan-canary/route'), 'POST', json(`${ADM}/scan-canary`, 'POST', undefined, true)) },
  { name: 'admin pin reveal', kind: 'route', errorBody: (b) => b?.ok === false && typeof b?.reason === 'string', seed: () => retarget(base('submitted', { pin_hash: PIN_HASH, pin_envelope: PIN_ENVELOPE }), PIN_SESSION),
    run: () => route(() => import('../app/api/admin/onboarding/pin/route'), 'POST', json(`${ADM}/onboarding/pin`, 'POST', { sessionId: PIN_SESSION, actingUserEmail: 'am@clixsy.com' }, true)) },
  { name: 'admin auth (password sign-in)', kind: 'route', seed: () => base('submitted'), expectNoDb: 'the password check reads the environment only',
    run: () => route(() => import('../app/api/admin/auth/route'), 'POST', json(`${ADM}/auth`, 'POST', { password: 'pw' })) },
  { name: 'admin test-sessions GET', kind: 'route', seed: () => ({ ...base('submitted'), clients: [{ id: CLIENT, workbook_id: 'test-1', client_name: 'T' }] }),
    run: () => route(() => import('../app/api/admin/test-sessions/route'), 'GET', json(`${ADM}/test-sessions`, 'GET', undefined, true)) },
  { name: 'admin test-sessions DELETE', kind: 'route', seed: () => ({ ...base('submitted'), clients: [{ id: CLIENT, workbook_id: 'test-1', client_name: 'T' }] }), noConverge: 'the purge removes the rows it reads, so a repeat is an empty 200 with different counts',
    run: () => route(() => import('../app/api/admin/test-sessions/route'), 'DELETE', json(`${ADM}/test-sessions`, 'DELETE', { workbookId: 'test-1' }, true)) },
  { name: 'server action unlockSessionAction', kind: 'action', seed: () => base('submitted', { pin_hash: 'x', pin_attempts: 3 }),
    run: async () => { const { unlockSessionAction } = await import('../lib/onboarding/admin-actions'); return inScope(() => unlockSessionAction(SESSION)); } },
  { name: 'server action getAmBypassLinkAction', kind: 'action', seed: () => base('submitted'),
    run: async () => { const { getAmBypassLinkAction } = await import('../lib/onboarding/admin-actions'); return inScope(() => getAmBypassLinkAction(SESSION)); } },
  { name: 'server action regeneratePinAction', kind: 'action', seed: () => base('submitted', { pin_hash: 'x' }), noConverge: 'each run mints a new random PIN',
    run: async () => { const { regeneratePinAction } = await import('../lib/onboarding/admin-actions'); return inScope(() => regeneratePinAction(SESSION)); } },
  { name: 'server action applyGbpLocationsAction', kind: 'action', seed: () => base('in_progress'),
    run: async () => { const { applyGbpLocationsAction } = await import('../lib/gbp/actions'); return inScope(() => applyGbpLocationsAction(SESSION, GBP_URL)); } },
];

// ---------------------------------------------------------------------------
// QUIET allowlist: REQUEST-path calls whose failure is deliberately NOT a 503.
// Keyed by scenario-name prefix and the call's table / method / select. An
// optional `expect` asserts what the response says instead.
// ---------------------------------------------------------------------------
interface Quiet { scenario: RegExp; table: string; method?: string; select?: RegExp; occ?: number; reason: string; expect?: (r: any, logs: string[]) => void }
const QUIET: Quiet[] = [
  { scenario: /./, table: 'onboarding_audit_events', method: 'POST', reason: 'audit rows are bookkeeping; recordAuditEvent logs its own failure and never fails the request' },
  { scenario: /^public (submit|update-access)/, table: 'rpc:record_onboarding_version', reason: 'the version-history row is written after the answers are saved. A missing submission version is rebuilt from the stored answers by the resubmit route before any merge (fail-closed there, covered by the resubmit scenarios), and access_update rows are never a merge base' },
  { scenario: /^public update-access/, table: 'onboarding_audit_events', method: 'HEAD', reason: 'hourly rate-limit counter read: fail-OPEN by design so a transient blip never locks a client out of fixing their access (nothing is written on the failing read)' },
  { scenario: /^admin refire-bridge/, table: 'onboarding_sessions', method: 'GET', select: /^submitted_at$/, reason: 'the sheet export re-reads submitted_at only to date the roster row; it falls back to the session value it already holds' },
  { scenario: /^admin scan-canary/, table: 'onboarding_site_intelligence', method: 'GET', select: /^\*$/, occ: 1, expect: (r) => assert.equal(r.body.ok, false, 'the canary says unhealthy'), reason: 'the scan reads its own record first; if that read fails the scan does not run, and the canary reports it as its own ok:false verdict (failure scan_failed) instead of a 503 because the verdict IS the probe answer' },
  { scenario: /^admin scan-canary/, table: 'onboarding_site_intelligence', method: 'DELETE', expect: (_r, l) => assert.ok(l.some((x) => /could not delete the canary record gen-\d+/.test(x)), 'the canary logs the failed delete with the record id'), reason: 'removing the throwaway canary record: a failure is logged with the record id and the verdict is unaffected' },
];

// ABSORBED: calls that are retried once. One failure changes nothing (the same
// response and the same end state as a clean run); two in a row leave the
// response unchanged and log an error naming the session or record.
interface Absorbed { scenario: RegExp; table: string; method?: string; reason: string; closed?: boolean }
const ABSORBED: Absorbed[] = [
  { scenario: /^public resubmit/, table: 'admin_activity_log', closed: true, reason: 'review alerts are retried once; if they still fail the route answers 503 before the drafts are cleared, so the retry rewrites them' },
  { scenario: /^public resubmit/, table: 'clients', method: 'GET', closed: true, reason: 'the workbook lookup belongs to the same retried unit as the alert insert' },
  { scenario: /^admin scan-canary/, table: 'onboarding_site_intelligence', method: 'PATCH', reason: 'scan status writes are retried once, then the record is marked failed or the error is logged' },
];

const find = <T extends { scenario: RegExp; table: string; method?: string; select?: RegExp; occ?: number }>(list: T[], scenario: string, c: Call): T | undefined =>
  list.find((q) => q.scenario.test(scenario) && q.table === c.table && (!q.method || q.method === c.method) && (!q.select || q.select.test(c.select)) && (q.occ === undefined || q.occ === c.occ));

// ---------------------------------------------------------------------------
// Runner.
// ---------------------------------------------------------------------------
const VOLATILE = /(_at|^updated_at|^created_at|^id|^token|^pin_hash|^pin_envelope|^evidence)$/;
function normalise(tables: Tables, withLogs = false): string {
  const strip = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(strip);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v as Row).filter(([k]) => !VOLATILE.test(k)).map(([k, x]) => [k, strip(x)]));
    }
    return v;
  };
  const skip = withLogs ? ['onboarding_audit_events', 'onboarding_open_events'] : ['onboarding_audit_events', 'onboarding_open_events', 'admin_activity_log'];
  const sorted = Object.fromEntries(Object.entries(tables).filter(([t]) => !skip.includes(t)).sort(([a], [b]) => a.localeCompare(b)));
  return JSON.stringify(strip(sorted), (_k, v) => v);
}

let logs: string[] = [];
const IDS = /\bs1\b|\bs2\b|gen-\d+|si-[a-z]+|3f2c1b9a-0000-4000-8000-000000000001/;

async function once(s: Scenario, failAt: number | null, mode: 'http' | 'network', keep?: Tables, span = 1) {
  if (!keep) { db.tables = s.seed(); db.seq = 0; }
  db.calls = [];
  db.failAt = failAt;
  db.failSpan = span;
  db.mode = mode;
  db.fk = s.fk ?? 'cascade';
  logs = [];
  return s.run();
}

function isFailureResult(s: Scenario, r: Awaited<ReturnType<Scenario['run']>>): { is503: boolean; detail: string } {
  if (s.kind === 'action') {
    const a = r as { ok: boolean; error?: string };
    return { is503: a.ok === false && a.error === DATABASE_UNAVAILABLE_MESSAGE, detail: JSON.stringify(a) };
  }
  const x = r as { status: number; body: unknown; retryAfter?: string | null };
  const b = x.body as { error?: unknown; code?: unknown } | null;
  const shape = s.errorBody ? s.errorBody(b) : typeof b?.error === 'string' && typeof b?.code === 'string';
  const ok = x.status === 503 && Number(x.retryAfter) > 0 && shape && !JSON.stringify(b).includes('detail') && !JSON.stringify(b).includes('injected failure');
  return { is503: ok, detail: `${x.status} ${JSON.stringify(x.body)}` };
}

const statusOf = (s: Scenario, r: unknown) => (s.kind === 'action' ? ((r as { ok: boolean }).ok ? 200 : 0) : (r as { status: number }).status);

function assertScansSettled(label: string) {
  for (const rec of db.tables.onboarding_site_intelligence ?? []) {
    assert.ok(['completed', 'failed'].includes(String(rec.status)) || ['si-running'].includes(String(rec.id)), `${label}: scan record ${rec.id} is left '${rec.status}'`);
  }
}

async function main() {
  NextRequest = (await import('next/server')).NextRequest;
  DATABASE_UNAVAILABLE_MESSAGE = (await import('../lib/supabase/db-failure')).DATABASE_UNAVAILABLE_MESSAGE;
  workAsyncStorage = (await import('next/dist/server/app-render/work-async-storage.external.js')).workAsyncStorage;
  workUnitAsyncStorage = (await import('next/dist/server/app-render/work-unit-async-storage.external.js')).workUnitAsyncStorage;
  RequestCookiesCtor = (await import('next/dist/compiled/@edge-runtime/cookies/index.js') as any).RequestCookies;
  const pinLib = await import('../lib/onboarding/pin');
  PIN_HASH = await pinLib.hashPin('654321');
  PIN_ENVELOPE = (await import('../lib/onboarding/pin-encryption')).encryptPin('654321');
  const realLookup = dns.lookup;
  dns.lookup = (async () => ({ address: '203.0.113.9', family: 4 })) as unknown as typeof dns.lookup;
  console.error = (...a: unknown[]) => { logs.push(a.map((x) => (x instanceof Error ? x.message : typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
  console.warn = () => {};
  const usedQuiet = new Set<Quiet>();
  const usedAbsorbed = new Set<Absorbed>();
  let total = 0;
  const matrix: string[] = [];
  let afterCalls = 0;

  for (const s of scenarios) {
    // Clean run: establishes the call count and the end state.
    const clean = await once(s, null, 'http');
    const cleanState = normalise(db.tables);
    const cleanStateWithLogs = normalise(db.tables, true);
    const n = db.calls.length;
    const callList = db.calls.map((c, i) => ({ ...c, occ: db.calls.slice(0, i).filter((x) => x.table === c.table && x.method === c.method && x.select === c.select).length + 1 }));
    if (s.kind === 'action') assert.equal((clean as { ok: boolean }).ok, true, `${s.name}: the clean run succeeds (${JSON.stringify(clean)})`);
    else assert.equal((clean as { status: number }).status, s.okStatus ?? 200, `${s.name}: the clean run answers ${s.okStatus ?? 200} (${JSON.stringify(clean)})`);
    assert.equal((clean as { afterError?: unknown }).afterError ?? null, null, `${s.name}: the after() work of a clean run does not throw`);
    s.verify?.(db.tables);
    if (/refire/.test(s.name)) assert.ok(!JSON.stringify((clean as { body: unknown }).body).includes('DECODER'), `${s.name}: the body carries a code, not the raw upstream text`);
    if (s.expectNoDb) {
      assert.equal(n, 0, `${s.name}: makes no database call (${s.expectNoDb})`);
      matrix.push(`${s.name}: 0 calls (${s.expectNoDb})`);
      continue;
    }
    assert.ok(n >= 1, `${s.name}: the path makes database calls`);
    const nAfter = callList.filter((c) => c.phase === 'after').length;
    afterCalls += nAfter;
    matrix.push(`${s.name}: ${n - nAfter} request calls${nAfter ? ` + ${nAfter} after() calls` : ''} x 2 modes`);

    for (let k = 1; k <= n; k++) {
      const failedCall = callList[k - 1];
      const absorbed = find(ABSORBED, s.name, failedCall);
      const retried = failedCall.phase === 'after' || Boolean(absorbed);
      const variants: Array<{ mode: 'http' | 'network'; span: number }> = [
        { mode: 'http', span: 1 },
        { mode: 'network', span: 1 },
        ...(retried ? [{ mode: 'http' as const, span: 2 }] : []),
      ];
      for (const { mode, span } of variants) {
        total++;
        const initial = normalise(s.seed());
        const result = await once(s, k, mode, undefined, span);
        const label = `${s.name} | call #${k} ${failedCall.phase === 'after' ? '(after) ' : ''}${failedCall.method} ${failedCall.table}${failedCall.select ? '?select=' + failedCall.select.slice(0, 30) : ''} | ${mode}${span > 1 ? ' twice' : ''}`;
        const { is503, detail } = isFailureResult(s, result);
        const afterError = (result as { afterError?: unknown }).afterError ?? null;
        assert.equal(afterError, null, `${label}: the after() work threw: ${String(afterError)}`);

        if (failedCall.phase === 'after') {
          assert.equal(statusOf(s, result), s.okStatus ?? 200, `${label}: a failure after the response cannot change it, got ${detail}`);
          assertScansSettled(label);
          if (span === 1) {
            // Scan status writes and the session link are retried once: one failure must leave no trace.
            if (failedCall.method === 'PATCH' && ['onboarding_site_intelligence', 'onboarding_sessions'].includes(failedCall.table) && /site-intelligence analyze/.test(s.name)) {
              assert.equal(normalise(db.tables), cleanState, `${label}: a retried write must absorb one failure and end in the clean-run state`);
            }
            if (normalise(db.tables) !== cleanState) assert.ok(logs.some((l) => IDS.test(l)), `${label}: the end state differs from a clean run and no error log names the session or record (logs: ${logs.map((l) => l.slice(0, 160)).join(' || ')})`);
          } else {
            assert.ok(logs.some((l) => IDS.test(l)), `${label}: two failures in a row are not logged with the session or record id`);
          }
          continue;
        }

        if (absorbed) {
          usedAbsorbed.add(absorbed);
          if (!(span > 1 && absorbed.closed)) assert.equal(statusOf(s, result), s.okStatus ?? 200, `${label}: a retried call must not change the response, got ${detail}`);
          if (span === 1) assert.equal(normalise(db.tables, true), cleanStateWithLogs, `${label}: one failure must be absorbed by the retry`);
          else if (absorbed.closed) {
            assert.ok(is503, `${label}: two failures in a row must answer 503, got ${detail}`);
            assert.ok((db.tables.onboarding_answer_drafts ?? []).length > 0, `${label}: the drafts must still be there so the retry rewrites the alert`);
            assert.ok(logs.some((l) => IDS.test(l)), `${label}: two failures in a row are not logged with the session or record id`);
          } else assert.ok(logs.some((l) => IDS.test(l)), `${label}: two failures in a row are not logged with the session or record id`);
          continue;
        }

        const quiet = find(QUIET, s.name, failedCall);
        if (quiet) {
          usedQuiet.add(quiet);
          quiet.expect?.(result, logs);
        } else {
          assert.ok(is503, `${label}: expected 503 / database-unavailable, got ${detail}`);
          if (/site-intelligence analyze|scan-canary/.test(s.name)) assertScansSettled(label);
          const wroteBefore = callList.slice(0, k - 1).some((c) => c.method !== 'GET' && c.method !== 'HEAD' && c.phase === 'request');
          if (!wroteBefore && !s.parallelWrites) assert.equal(normalise(db.tables), initial, `${label}: data changed although nothing was written before the failing call`);
          if (!s.noConverge) {
            await once(s, null, 'http', db.tables);
            assert.equal(normalise(db.tables), cleanState, `${label}: a clean retry does not converge to the clean-run state`);
          }
        }
      }
    }
  }

  for (const q of QUIET) {
    assert.ok(usedQuiet.has(q), `quiet entry never exercised, remove it: ${q.scenario} ${q.table} (${q.reason})`);
  }
  for (const q of ABSORBED) {
    assert.ok(usedAbsorbed.has(q), `absorbed entry never exercised, remove it: ${q.scenario} ${q.table} (${q.reason})`);
  }
  assert.ok(afterCalls > 0, 'after() work was exercised');

  dns.lookup = realLookup;
  globalThis.fetch = realFetch;
  console.error = realError;
  console.warn = realWarn;
  console.log(matrix.join('\n'));
  console.log(`db-failure-matrix: ${scenarios.length} scenarios, ${total} injected failures (${afterCalls} after() calls), ${QUIET.length} quiet entries, ${ABSORBED.length} retried entries, all passed`);
}

main().catch((e) => {
  console.error = realError;
  console.error(e);
  process.exit(1);
});
