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

import { AsyncLocalStorage } from 'node:async_hooks';
(globalThis as unknown as { AsyncLocalStorage?: unknown }).AsyncLocalStorage ??= AsyncLocalStorage;

process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://supabase.test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test-key';
process.env.SHARED_INTEGRATION_BEARER_TOKEN = 'test-bearer';
process.env.ADMIN_PASSWORD = 'pw';
process.env.ADMIN_SESSION_SECRET = 'secret';
process.env.SITE_INTELLIGENCE_UNUSED = '1';

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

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
}

const db: { tables: Tables; calls: Call[]; failAt: number | null; mode: 'http' | 'network'; seq: number } = {
  tables: {},
  calls: [],
  failAt: null,
  mode: 'http',
  seq: 0,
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

  db.calls.push({ n: db.calls.length + 1, table, method, select: url.searchParams.get('select') ?? '' });
  if (db.failAt === db.calls.length) {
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
    db.tables[table] = rows.filter((r) => !matches(r, url.searchParams));
    return new Response(null, { status: 204 });
  }
  throw new Error(`fake PostgREST: unsupported ${method}`);
}

globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.origin === 'http://supabase.test') return postgrest(url, init);
  throw new TypeError(`unexpected outbound fetch in the matrix: ${url.href}`);
}) as typeof fetch;

// ---------------------------------------------------------------------------
// Request scope: after() and cookies().
// ---------------------------------------------------------------------------
/* eslint-disable @typescript-eslint/no-explicit-any */
let workAsyncStorage: any;
let workUnitAsyncStorage: any;
let RequestCookiesCtor: any;

function inScope<T>(fn: () => Promise<T>): Promise<T> {
  const cookieHeader = `admin_token=${createHash('sha256').update('pw:secret').digest('hex')}`;
  const cookies = new RequestCookiesCtor(new Headers({ cookie: cookieHeader }));
  const store = { afterContext: { after: () => undefined } };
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
    onboarding_site_intelligence: [{ id: 'si-done', website_url: 'https://example.com/', status: 'completed', prefill_map: {}, question_overrides: {}, branding: {}, insights: {} }],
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
  const res = await inScope(() => mod[method](req, { params: Promise.resolve({ id: SESSION }) }));
  let body: unknown = null;
  try { body = await res.clone().json(); } catch { /* empty body */ }
  return { status: res.status, body, retryAfter: res.headers.get('retry-after') };
}

const DRAFT = { session_id: SESSION, step_key: 'primary_contact', answers: { ...PRIMARY, main_contact_name: 'Pat Changed', website_url: 'https://new.example' }, answer_sources: {}, updated_at: '2026-02-01T00:00:00Z' };
const GBP_URL = [{ url: 'https://maps.google.com/?cid=1' }];

const scenarios: Scenario[] = [
  { name: 'public session GET (in progress)', kind: 'route', seed: () => base('in_progress'),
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
  { name: 'public verify-pin (wrong PIN: the 401 path)', kind: 'route', seed: () => base('in_progress'), okStatus: 200,
    run: () => route(() => import('../app/api/public/onboarding/verify-pin/route'), 'POST', json(`${PUB}/verify-pin`, 'POST', { token: 't', pin: '123456' })) },
  { name: 'public update-access (with an open draft)', kind: 'route',
    seed: () => ({ ...base('submitted'), onboarding_answer_drafts: [{ session_id: SESSION, step_key: 'access_checklist', answers: { has_youtube: 'no' }, answer_sources: {}, updated_at: '2026-02-01T00:00:00Z' }] }),
    run: () => route(() => import('../app/api/public/onboarding/update-access/route'), 'POST', json(`${PUB}/update-access`, 'POST', { token: 't', answers: { has_youtube: 'yes' } })) },
  { name: 'public resubmit (with drafts)', kind: 'route', seed: () => ({ ...base('submitted'), onboarding_answer_drafts: [clone(DRAFT)] }),
    run: () => route(() => import('../app/api/public/onboarding/resubmit/route'), 'POST', json(`${PUB}/resubmit`, 'POST', { token: 't' })) },
  { name: 'public site-intelligence status', kind: 'route', seed: () => base('in_progress', { site_intelligence_id: 'si-done' }),
    run: () => route(() => import('../app/api/public/site-intelligence/status/route'), 'POST', json('http://localhost/api/public/site-intelligence/status', 'POST', { token: 't' })) },
  { name: 'public site-intelligence analyze (reuses the linked scan)', kind: 'route', seed: () => base('in_progress', { site_intelligence_id: 'si-done' }),
    run: () => route(() => import('../app/api/public/site-intelligence/analyze/route'), 'POST', json('http://localhost/api/public/site-intelligence/analyze', 'POST', { token: 't', websiteUrl: 'https://example.com' })) },
  { name: 'admin sessions list', kind: 'route', seed: () => base('submitted'),
    run: () => route(() => import('../app/api/admin/onboarding/sessions/route'), 'GET', json(`${ADM}/onboarding/sessions`, 'GET')) },
  { name: 'admin session detail GET', kind: 'route', seed: () => base('submitted'),
    run: () => route(() => import('../app/api/admin/onboarding/sessions/[id]/route'), 'GET', json(`${ADM}/onboarding/sessions/s1`, 'GET')) },
  { name: 'admin session DELETE', kind: 'route', seed: () => base('submitted'), noConverge: 'a retry after the session row is gone is a 404 by design; the 503 on the client-row delete names the client id in the log for cleanup',
    run: () => route(() => import('../app/api/admin/onboarding/sessions/[id]/route'), 'DELETE', json(`${ADM}/onboarding/sessions/s1`, 'DELETE')) },
  { name: 'admin am-link', kind: 'route', seed: () => base('submitted'),
    run: () => route(() => import('../app/api/admin/onboarding/sessions/[id]/am-link/route'), 'POST', json(`${ADM}/onboarding/sessions/s1/am-link`, 'POST', undefined, true)) },
  { name: 'admin regenerate-pin', kind: 'route', seed: () => base('submitted', { pin_hash: 'x' }), noConverge: 'each run mints a new random PIN',
    run: () => route(() => import('../app/api/admin/onboarding/sessions/[id]/regenerate-pin/route'), 'POST', json(`${ADM}/onboarding/sessions/s1/regenerate-pin`, 'POST', undefined, true)) },
  { name: 'admin unlock', kind: 'route', seed: () => base('submitted', { pin_hash: 'x', pin_attempts: 3 }),
    run: () => route(() => import('../app/api/admin/onboarding/sessions/[id]/unlock/route'), 'POST', json(`${ADM}/onboarding/sessions/s1/unlock`, 'POST', undefined, true)) },
  { name: 'admin refire-bridge', kind: 'route', seed: () => base('submitted'),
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
// QUIET allowlist: calls whose failure is deliberately NOT a 503. Keyed by
// scenario-name prefix and the call's table / method / select.
// ---------------------------------------------------------------------------
interface Quiet { scenario: RegExp; table: string; method?: string; select?: RegExp; minCall?: number; reason: string }
const QUIET: Quiet[] = [
  { scenario: /^public session GET/, table: 'clients', method: 'GET', reason: 'client name on the gated screens: a missing name shows an empty heading, nothing is lost' },
  { scenario: /^public session GET/, table: 'onboarding_sessions', method: 'GET', select: /si_prefill_snapshot/, reason: 'prefill snapshots: a failed read shows the form without suggestions; saved answers are unaffected' },
  { scenario: /./, table: 'onboarding_audit_events', method: 'POST', reason: 'audit rows are bookkeeping; recordAuditEvent logs its own failure and never fails the request' },
  { scenario: /./, table: 'rpc:record_onboarding_version', reason: 'version history row is written after the answers are saved; recordOnboardingVersion is total by design and audits its own failure' },
  { scenario: /^public update-access/, table: 'onboarding_audit_events', method: 'HEAD', reason: 'hourly rate-limit counter read: fail-OPEN by design so a transient blip never locks a client out of fixing their access (nothing is written on the failing read)' },
  { scenario: /^public resubmit/, table: 'admin_activity_log', reason: 'review-log rows after the answers are saved never fail the resubmission' },
  { scenario: /^public resubmit/, table: 'clients', method: 'GET', reason: 'workbook lookup for the review-log row only' },
  { scenario: /^admin refire-bridge/, table: '*', minCall: 3, reason: 'calls #3+ are made inside fireDashboardClientBridge and exportSubmissionToSheet (the Workbook bridge and sheet export, out of scope for this change); both log their own failures and never throw, and the route reports each side effect separately by design. The route own lookups (#1 session, #2 client) are asserted as 503' },
  { scenario: /^admin site-intelligence analyze \(new scan\)/, table: 'onboarding_sessions', method: 'PATCH', reason: 'the dedup FK write after the scan record exists: failing the request would waste a scan that is already created and queued, so it logs and continues (same disposition as the public route); the link is only ever missing, never overwritten' },
];

function isQuiet(scenario: string, c: Call): Quiet | undefined {
  return QUIET.find((q) => q.scenario.test(scenario) && (q.table === '*' || q.table === c.table) && (q.minCall === undefined || c.n >= q.minCall) && (!q.method || q.method === c.method) && (!q.select || q.select.test(c.select)));
}

// ---------------------------------------------------------------------------
// Runner.
// ---------------------------------------------------------------------------
const VOLATILE = /(_at|^updated_at|^created_at|^id|^token|^pin_hash|^pin_envelope)$/;
function normalise(tables: Tables): string {
  const strip = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(strip);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v as Row).filter(([k]) => !VOLATILE.test(k)).map(([k, x]) => [k, strip(x)]));
    }
    return v;
  };
  const sorted = Object.fromEntries(Object.entries(tables).filter(([t]) => t !== 'onboarding_audit_events' && t !== 'admin_activity_log').sort(([a], [b]) => a.localeCompare(b)));
  return JSON.stringify(strip(sorted), (_k, v) => v);
}

async function once(s: Scenario, failAt: number | null, mode: 'http' | 'network', keep?: Tables) {
  if (!keep) db.tables = s.seed();
  db.calls = [];
  db.failAt = failAt;
  db.mode = mode;
  return s.run();
}

function isFailureResult(s: Scenario, r: Awaited<ReturnType<Scenario['run']>>): { is503: boolean; detail: string } {
  if (s.kind === 'action') {
    const a = r as { ok: boolean; error?: string };
    return { is503: a.ok === false && a.error === DATABASE_UNAVAILABLE_MESSAGE, detail: JSON.stringify(a) };
  }
  const x = r as { status: number; body: unknown; retryAfter?: string | null };
  const b = x.body as { error?: unknown; code?: unknown } | null;
  const ok = x.status === 503 && Number(x.retryAfter) > 0 && typeof b?.error === 'string' && typeof b?.code === 'string' && !JSON.stringify(b).includes('detail');
  return { is503: ok, detail: `${x.status} ${JSON.stringify(x.body)}` };
}

async function main() {
  NextRequest = (await import('next/server')).NextRequest;
  DATABASE_UNAVAILABLE_MESSAGE = (await import('../lib/supabase/db-failure')).DATABASE_UNAVAILABLE_MESSAGE;
  workAsyncStorage = (await import('next/dist/server/app-render/work-async-storage.external.js')).workAsyncStorage;
  workUnitAsyncStorage = (await import('next/dist/server/app-render/work-unit-async-storage.external.js')).workUnitAsyncStorage;
  RequestCookiesCtor = (await import('next/dist/compiled/@edge-runtime/cookies/index.js') as any).RequestCookies;
  console.error = () => {};
  console.warn = () => {};
  const usedQuiet = new Set<Quiet>();
  let total = 0;
  const matrix: string[] = [];

  for (const s of scenarios) {
    // Clean run: establishes the call count and the end state.
    const clean = await once(s, null, 'http');
    const cleanState = normalise(db.tables);
    const n = db.calls.length;
    const callList = db.calls.map((c) => ({ ...c }));
    if (s.kind === 'action') assert.equal((clean as { ok: boolean }).ok, true, `${s.name}: the clean run succeeds (${JSON.stringify(clean)})`);
    else assert.equal((clean as { status: number }).status, s.okStatus ?? 200, `${s.name}: the clean run answers ${s.okStatus ?? 200} (${JSON.stringify(clean)})`);
    assert.ok(n >= 1, `${s.name}: the path makes database calls`);
    matrix.push(`${s.name}: ${n} calls x 2 modes`);

    for (let k = 1; k <= n; k++) {
      for (const mode of ['http', 'network'] as const) {
        total++;
        const initial = normalise(s.seed());
        const result = await once(s, k, mode);
        const failedCall = callList[k - 1];
        const quiet = isQuiet(s.name, failedCall);
        const label = `${s.name} | call #${k} ${failedCall.method} ${failedCall.table}${failedCall.select ? '?select=' + failedCall.select.slice(0, 30) : ''} | ${mode}`;
        const { is503, detail } = isFailureResult(s, result);
        if (quiet) {
          usedQuiet.add(quiet);
        } else {
          assert.ok(is503, `${label}: expected 503 / database-unavailable, got ${detail}`);
          const wroteBefore = callList.slice(0, k - 1).some((c) => c.method !== 'GET' && c.method !== 'HEAD');
          if (!wroteBefore) assert.equal(normalise(db.tables), initial, `${label}: data changed although nothing was written before the failing call`);
          if (!s.noConverge) {
            const retry = await once(s, null, 'http', db.tables);
            assert.equal(normalise(db.tables), cleanState, `${label}: a clean retry does not converge to the clean-run state`);
            void retry;
          }
        }
      }
    }
  }

  for (const q of QUIET) {
    assert.ok(usedQuiet.has(q), `quiet entry never exercised, remove it: ${q.scenario} ${q.table} (${q.reason})`);
  }

  globalThis.fetch = realFetch;
  console.error = realError;
  console.warn = realWarn;
  console.log(matrix.join('\n'));
  console.log(`db-failure-matrix: ${scenarios.length} scenarios, ${total} injected failures, all passed`);
}

main().catch((e) => {
  console.error = realError;
  console.error(e);
  process.exit(1);
});
