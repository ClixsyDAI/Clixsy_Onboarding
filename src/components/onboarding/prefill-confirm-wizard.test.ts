// Run: npx tsx src/components/onboarding/prefill-confirm-wizard.test.ts (also collected by `npm test`)
//
// D14.16. A saved answer that equals the scan's suggestion and has no source is "pending". An explicit save of
// its step by the client confirms it (accepted_prefill), typing over it records typed, and a client with nothing
// pending records nothing. Proved through the real Wizard in a DOM, through OnboardingShell's session payload,
// and through the session GET route that supplies pendingConfirm. fetch is stubbed; nothing touches the network.

import { JSDOM } from 'jsdom';
import { createElement, act } from 'react';

console.log('[[SUITE-CONTRACT]] sections=3');

let failed = false;
function assert(cond: boolean, label: string) {
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${label}`);
  if (!cond) failed = true;
}

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
const g = globalThis as Record<string, unknown>;
for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLButtonElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'MutationObserver', 'SVGElement']) {
  const v = (dom.window as unknown as Record<string, unknown>)[k];
  if (v !== undefined) Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
}
g.IS_REACT_ACT_ENVIRONMENT = true;
// react-dom reads the DOM globals when it loads, so it is imported after they exist.
const win = dom.window as unknown as Window & typeof globalThis;
win.scrollTo = (() => {}) as typeof win.scrollTo;
(win.HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {};
(win as unknown as { matchMedia: unknown }).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
(win as unknown as { ResizeObserver: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
(g as { ResizeObserver: unknown }).ResizeObserver = (win as unknown as { ResizeObserver: unknown }).ResizeObserver;
(g as { matchMedia: unknown }).matchMedia = (win as unknown as { matchMedia: unknown }).matchMedia;

type Save = { stepKey: string; answers: Record<string, unknown>; completed: boolean; answerSources: Record<string, string> };
let saves: Save[] = [];
const realFetch = globalThis.fetch;
let saveStatus = 200;
function stubFetch() {
  saves = [];
  saveStatus = 200;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const path = new URL(String(input), 'http://localhost').pathname;
    if (path === '/api/public/onboarding/save-step') {
      saves.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify(saveStatus === 200 ? { success: true, currentStep: 1 } : { error: 'Failed to save answers' }), { status: saveStatus, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
}

const buttonByText = (t: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === t);
const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const input = (name: string) => document.getElementById(name) as HTMLInputElement | HTMLTextAreaElement;

async function type(name: string, value: string) {
  const el = input(name);
  const proto = el instanceof win.HTMLTextAreaElement ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new win.Event('input', { bubbles: true }));
  });
}

const initialAnswers = {
  primary_contact: { answers: { website_url: 'walklaw.example' }, completed: true },
  business_overview: { answers: { business_name: 'Walk Law Group', business_phone: '(555) 999-0000', physical_address: '1 Main St' }, completed: false },
};

async function openWizard(pendingConfirm?: Record<string, string[]>, extra: Record<string, unknown> = {}) {
  stubFetch();
  const { default: Wizard } = await import('./Wizard');
  const { createRoot } = await import('react-dom/client');
  const host = document.getElementById('root')!;
  host.innerHTML = '';
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(Wizard, {
      token: 'tok-test',
      initialStep: 2,
      initialAnswers,
      sessionStatus: 'in_progress',
      flowVersion: 'v2',
      welcomeWizardSeen: true,
      pendingConfirm,
      ...extra,
    }));
  });
  await wait(3200);
  return root;
}

const sessionPayload = (pendingConfirm?: Record<string, string[]>) => ({
  session: { id: 's1', status: 'in_progress', currentStep: 2, flowVersion: 'v2', logoUrl: null, lastSavedAt: null, submittedAt: null, pinSet: false, welcomeWizardSeen: true, isAmBypass: false, accountManager: null, vertical: 'law_firm' },
  client: { name: 'Walk Law', contactName: 'Pat' },
  answers: initialAnswers,
  drafts: {},
  pendingConfirm,
  steps: [],
  totalSteps: 12,
  siteIntelligence: null,
  siteIntelligencePending: null,
});

async function openShell(pendingConfirm?: Record<string, string[]>) {
  stubFetch();
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname === '/api/public/onboarding/session') {
      return new Response(JSON.stringify(sessionPayload(pendingConfirm)), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return inner(input as RequestInfo, init);
  }) as typeof fetch;
  const { default: Shell } = await import('./OnboardingShell');
  const { createRoot } = await import('react-dom/client');
  const host = document.getElementById('root')!;
  host.innerHTML = '';
  const root = createRoot(host);
  await act(async () => { root.render(createElement(Shell, { token: 'tok-test' })); });
  await wait(3500);
  return root;
}

async function saveAndExit() {
  await act(async () => { buttonByText('Save and exit')!.click(); });
  await wait(300);
}

async function main() {
  const origError = console.error;
  console.error = (...a: unknown[]) => { if (!String(a[0]).includes('not wrapped in act')) origError(...a); };
  try {
    console.log('--- 1. the Wizard confirms pending answers on an explicit save ---');
    let root = await openWizard({ business_overview: ['business_name', 'business_phone'] });
    await saveAndExit();
    assert(saves.length === 1 && saves[0].stepKey === 'business_overview', 'one save for the open step');
    assert(saves[0]?.answerSources?.business_name === 'accepted_prefill' && saves[0]?.answerSources?.business_phone === 'accepted_prefill', 'untouched pending answers are saved as accepted_prefill');
    assert(!('physical_address' in (saves[0]?.answerSources ?? {})), 'an answer that is not pending gets no source');
    assert(saves[0]?.answers?.business_name === 'Walk Law Group' && saves[0]?.answers?.business_phone === '(555) 999-0000', 'the values are saved exactly as they were');
    await act(async () => { root.unmount(); });

    root = await openWizard();
    await saveAndExit();
    assert(saves.length === 1 && Object.keys(saves[0]?.answerSources ?? {}).length === 0, 'with nothing pending the same save records no source');
    await act(async () => { root.unmount(); });

    root = await openWizard({ business_overview: ['business_name', 'business_phone'] });
    await type('business_name', 'Walk Law Group LLP');
    await wait(1300);
    await saveAndExit();
    const last = saves[saves.length - 1];
    assert(last?.answerSources?.business_name === 'typed' && last?.answerSources?.business_phone === 'accepted_prefill', 'an edited pending answer is typed; the untouched one is accepted_prefill');
    await act(async () => { root.unmount(); });

    console.log('--- 2. the session payload reaches the Wizard through OnboardingShell ---');
    root = await openShell({ business_overview: ['business_name'] });
    await saveAndExit();
    assert(saves.length === 1 && saves[0]?.answerSources?.business_name === 'accepted_prefill', 'pendingConfirm from the session payload is confirmed on Save and exit');
    assert(!('business_phone' in (saves[0]?.answerSources ?? {})), 'only the answer the payload named');
    await act(async () => { root.unmount(); });
    root = await openShell();
    await saveAndExit();
    assert(saves.length === 1 && Object.keys(saves[0]?.answerSources ?? {}).length === 0, 'a payload with no pendingConfirm records nothing');
    await act(async () => { root.unmount(); });

    console.log('--- 3. the session GET route supplies pendingConfirm ---');
    await routeSection();
  } finally {
    console.error = origError;
    globalThis.fetch = realFetch;
  }
  console.log('[[SUITE-END]] sections=3');
  process.exit(failed ? 1 : 0);
}

type Row = Record<string, unknown>;
let db: Record<string, Row[]> = {};

function installDbStub() {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.host !== 'stub.supabase.test') return json({ outward: true });
    const name = /\/rest\/v1\/(.+)$/.exec(url.pathname)?.[1] ?? '';
    if (name.startsWith('rpc/')) return json(null);
    const table = (db[name] ??= []);
    const filters = [...url.searchParams].filter(([k]) => !['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'].includes(k));
    const hit = table.filter((r) => filters.every(([c, e]) => (e.startsWith('eq.') ? String(r[c]) === e.slice(3) : true)));
    const headers = new Headers(init?.headers);
    const wantsObject = headers.get('accept')?.includes('pgrst.object') ?? false;
    if (method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-range': `*/${hit.length}` } });
    if (method === 'GET') {
      if (wantsObject) return hit.length === 1 ? json(hit[0]) : json({ code: 'PGRST116', message: 'none' }, 406);
      return json(hit);
    }
    return new Response(null, { status: method === 'POST' ? 201 : 204 });
  }) as typeof fetch;
}

async function routeSection() {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://stub.supabase.test';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'stub-service-role-key-for-the-prefill-confirm-test';
  const { GET } = await import('../../app/api/public/onboarding/session/route');
  const { NextRequest } = await import('next/server');
  const snapshot = {
    business_name: { suggested_value: 'Walk Law Group', policy: 'autofill' },
    business_phone: { suggested_value: '(555) 010-1010', policy: 'autofill' },
    physical_address: { suggested_value: '1 Main St', policy: 'autofill' },
  };
  const seed = (status: string, drafts: Row[] = []) => {
    db = {
      clients: [{ id: 'c1', client_name: 'Walk Law', workbook_id: 'wb1', primary_contact_name: 'Pat' }],
      onboarding_sessions: [{ id: 's1', client_id: 'c1', token: 'tok-r', status, flow_version: 'v2', current_step: 2, vertical: 'law_firm', pin_hash: null, pin_attempts: 0, si_prefill_snapshot: snapshot }],
      onboarding_answers: [
        { id: 'a1', session_id: 's1', step_key: 'business_overview', completed: true, answers: { business_name: 'Walk Law Group', business_phone: '(555) 010-1010', physical_address: '1 Main St', other: 'x' }, answer_sources: { business_phone: 'client_typed' } },
        { id: 'a2', session_id: 's1', step_key: 'primary_contact', completed: true, answers: { business_name: 'Different' }, answer_sources: {} },
      ],
      onboarding_answer_drafts: drafts,
    };
  };
  const get = async () => {
    installDbStub();
    const { signAmBypass } = await import('../../lib/onboarding/am-bypass');
    const res = await GET(new NextRequest('http://localhost/api/public/onboarding/session?token=tok-r', { headers: { 'x-am-bypass': signAmBypass('s1') } }));
    assert(res.status === 200, 'session GET answers 200');
    return (await res.json()) as { pendingConfirm?: Record<string, string[]>; answers: Record<string, { answers: Record<string, unknown> }> };
  };

  seed('in_progress');
  let body = await get();
  assert(JSON.stringify(body.pendingConfirm) === JSON.stringify({ business_overview: ['business_name', 'physical_address'] }), 'the payload names the saved answers that match the scan and have no source (a sourced one and a different value are left out)');
  assert(body.answers.business_overview.answers.business_name === 'Walk Law Group', 'the answers in the payload are unchanged');

  seed('submitted', [{ session_id: 's1', step_key: 'business_overview', answers: { business_name: 'Walk Law Group', business_phone: '(555) 010-1010', physical_address: '1 Main St' }, answer_sources: { business_name: 'client_accepted_prefill' } }]);
  body = await get();
  assert(JSON.stringify(body.pendingConfirm) === JSON.stringify({ business_overview: ['business_phone', 'physical_address'] }), 'a held draft replaces the saved row: its own recorded source clears business_name');

  seed('in_progress');
  db.onboarding_sessions[0].si_prefill_snapshot = null;
  body = await get();
  assert(JSON.stringify(body.pendingConfirm) === '{}', 'no scan snapshot: nothing pending');
}

main().catch((e) => { console.error(e); process.exit(1); });
