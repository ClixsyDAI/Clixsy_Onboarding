// Run: npx tsx src/components/onboarding/save-on-intent.test.ts
//
// D14.13. The real Wizard in a DOM, on a step whose fields the site scan
// pre-filled. Opening the step or leaving it without touching anything saves
// nothing; the pre-fills stay suggestions. Changing a field saves the step
// once, with that field marked typed and the untouched pre-fills left out.
// Next saves the pre-fills as accepted_prefill, and a field the client edited
// first as typed. fetch is stubbed; nothing touches the network.

import { JSDOM } from 'jsdom';
import { createElement, act } from 'react';

console.log('[[SUITE-CONTRACT]] sections=5');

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
function stubFetch() {
  saves = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const path = new URL(String(input), 'http://localhost').pathname;
    if (path === '/api/public/onboarding/save-step') {
      saves.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ success: true, currentStep: 1 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
}

const text = () => document.body.textContent ?? '';
const buttonByText = (t: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === t);
const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const input = (name: string) => document.getElementById(name) as HTMLInputElement | HTMLTextAreaElement;
const hint = (name: string) => !!document.querySelector(`[data-suggestion="${name}"]`);

async function type(name: string, value: string) {
  const el = input(name);
  const proto = el instanceof win.HTMLTextAreaElement ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new win.Event('input', { bubbles: true }));
  });
}

const prefillMap = {
  business_name: { suggested_value: 'Walk Law Group', confidence: 0.9, policy: 'autofill' as const, evidence: [] },
  business_phone: { suggested_value: '(555) 010-1010', confidence: 0.9, policy: 'autofill' as const, evidence: [] },
};

async function open() {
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
      initialAnswers: {
        primary_contact: { answers: { website_url: 'walklaw.example' }, completed: true },
        business_overview: { answers: { physical_address: '1 Main St' }, completed: false },
      },
      sessionStatus: 'in_progress',
      flowVersion: 'v2',
      welcomeWizardSeen: true,
      siteIntelligence: { prefill_map: prefillMap },
    }));
  });
  await wait(3200);
  return root;
}

async function main() {
  const origError = console.error;
  console.error = (...a: unknown[]) => { if (!String(a[0]).includes('not wrapped in act')) origError(...a); };
  try {
    console.log('--- 1. opening a pre-filled step and leaving it saves nothing ---');
    let root = await open();
    assert(input('business_name')?.value === 'Walk Law Group' && input('business_phone')?.value === '(555) 010-1010', 'the pre-filled values show in their fields');
    assert(hint('business_name') && hint('business_phone') && text().includes('Suggested from your website'), 'each pre-filled field is marked as a suggestion');
    assert(!hint('physical_address'), 'a field the client already saved is not marked');
    await wait(1300);
    assert(saves.length === 0, 'no save-step request after the debounce has passed');
    await act(async () => { buttonByText('Back')!.click(); });
    await wait(600);
    assert(saves.length === 0, 'Back sends no save-step request');
    await act(async () => { document.querySelector<HTMLButtonElement>('button[title="Business Overview"]')!.click(); });
    await wait(1300);
    assert(!!input('business_name'), 'a step icon took us back to Business Overview');
    await act(async () => { document.querySelector<HTMLButtonElement>('button[title="Primary Contact"]')!.click(); });
    await wait(1300);
    assert(saves.length === 0, 'leaving by a step icon sends no save-step request');
    await act(async () => { root.unmount(); });

    console.log('--- 2. changing one field saves the step once ---');
    root = await open();
    await type('business_name', 'Walk Law Group LLP');
    await wait(1300);
    assert(saves.length === 1, 'exactly one save-step request after the debounce');
    const s = saves[0];
    assert(s?.stepKey === 'business_overview' && s.completed === false, 'it saves the open step, not completed');
    assert(s?.answerSources?.business_name === 'typed', 'the changed field is marked typed');
    assert(!('business_phone' in (s?.answers ?? {})), 'the untouched pre-fill is not saved');
    assert(!hint('business_name') && hint('business_phone'), 'the mark drops for the edited field and stays on the untouched one');
    await act(async () => { root.unmount(); });

    console.log('--- 3. Next on untouched pre-fills saves them as accepted ---');
    root = await open();
    await act(async () => { buttonByText('Next')!.click(); });
    await wait(300);
    assert(saves.length === 1 && saves[0].completed === true, 'one completed save');
    assert(saves[0]?.answers?.business_name === 'Walk Law Group' && saves[0]?.answers?.business_phone === '(555) 010-1010', 'both pre-filled values are in the saved answers');
    assert(saves[0]?.answerSources?.business_name === 'accepted_prefill' && saves[0]?.answerSources?.business_phone === 'accepted_prefill', 'both are marked accepted_prefill');
    assert(!('physical_address' in (saves[0]?.answerSources ?? {})), 'a field that was neither typed nor pre-filled gets no mark');
    await act(async () => { root.unmount(); });

    console.log('--- 4. a pre-fill edited before Next is marked typed ---');
    root = await open();
    await type('business_phone', '(555) 999-0000');
    await act(async () => { buttonByText('Next')!.click(); });
    await wait(300);
    const next = saves.filter((x) => x.completed);
    assert(next.length === 1, 'Next saves the step completed');
    assert(next[0]?.answerSources?.business_phone === 'typed' && next[0]?.answerSources?.business_name === 'accepted_prefill', 'the edited one is typed, the untouched one is accepted_prefill');
    assert(next[0]?.answers?.business_phone === '(555) 999-0000', 'the typed value is what is saved');
    await act(async () => { root.unmount(); });

    console.log('--- 5. leaving a changed step at once still saves it ---');
    root = await open();
    await type('business_name', 'Walk Law Group LLP');
    await act(async () => { buttonByText('Back')!.click(); });
    await wait(1300);
    assert(saves.length === 1 && saves[0].stepKey === 'business_overview', 'Back right after a change saves that step once');
    assert(saves[0]?.answerSources?.business_name === 'typed' && !('business_phone' in (saves[0]?.answers ?? {})), 'with the field typed and the untouched pre-fill left out');
    await act(async () => { root.unmount(); });
  } finally {
    console.error = origError;
    globalThis.fetch = realFetch;
  }
  console.log('[[SUITE-END]] sections=5');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
