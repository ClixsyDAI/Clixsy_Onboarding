// Run: npx tsx src/components/onboarding/save-race.test.ts
//
// D14.15 fix round 1. The real Wizard in a DOM.
// 1. A save that resolves after the client has left the step does not mark the new step Saved or Saving.
// 2. A failed Save and exit shows its message in the footer, next to the button.
// 3. An edit on the new step while the old step's save is in flight is still saved.
// 4. The new step's Next and Save and exit are not disabled by the old step's save.
// 5. After an awaited Next, no render of the new step says Saved.
// 6. A failed save clears Saved and shows a plain message, not the browser's text.
// 7. A pre-fill card stops saying "We found <suggestion>" once the value differs.
// fetch is stubbed; nothing touches the network.

import { JSDOM } from 'jsdom';
import { createElement, act } from 'react';

console.log('[[SUITE-CONTRACT]] sections=7');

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

type Save = { stepKey: string; answers: Record<string, unknown> };
let saves: Save[] = [];
const realFetch = globalThis.fetch;
let saveStatus = 200;
let saveDelayMs = 0;
let failNetwork = false;
function stubFetch() {
  saves = [];
  saveStatus = 200;
  saveDelayMs = 0;
  failNetwork = false;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const path = new URL(String(input), 'http://localhost').pathname;
    if (path === '/api/public/onboarding/save-step') {
      if (failNetwork) throw new TypeError('Failed to fetch');
      saves.push(JSON.parse(String(init?.body)));
      const delay = saveDelayMs;
      if (delay) await new Promise((r) => setTimeout(r, delay));
      return new Response(JSON.stringify(saveStatus === 200 ? { success: true, currentStep: 1 } : { error: 'Failed to save answers' }), { status: saveStatus, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
}

const buttonByText = (t: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === t);
const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const input = (name: string) => document.getElementById(name) as HTMLInputElement | HTMLTextAreaElement;
const footer = () => document.querySelector('footer')?.textContent ?? '';

async function type(name: string, value: string) {
  const el = input(name);
  const proto = el instanceof win.HTMLTextAreaElement ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new win.Event('input', { bubbles: true }));
  });
}

async function open(siteIntelligence?: unknown, businessOverview: Record<string, unknown> = { physical_address: '1 Main St' }, initialStep = 2) {
  stubFetch();
  const { default: Wizard } = await import('./Wizard');
  const { createRoot } = await import('react-dom/client');
  const host = document.getElementById('root')!;
  host.innerHTML = '';
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(Wizard, {
      token: 'tok-test',
      initialStep,
      initialAnswers: {
        primary_contact: { answers: { website_url: 'walklaw.example' }, completed: true },
        business_overview: { answers: businessOverview, completed: false },
      },
      sessionStatus: 'in_progress',
      flowVersion: 'v2',
      welcomeWizardSeen: true,
      siteIntelligence,
    } as never));
  });
  await wait(3200);
  return root;
}

async function main() {
  const origError = console.error;
  console.error = (...a: unknown[]) => { if (!String(a[0]).includes('not wrapped in act')) origError(...a); };
  try {
    console.log('--- 1. a save that resolves after leaving the step does not mark the new step ---');
    let root = await open();
    saveDelayMs = 1000;
    await type('business_name', 'Walk Law Group LLP');
    await act(async () => { buttonByText('Back')!.click(); });
    await wait(500);
    assert(saves.length === 1 && saves[0].stepKey === 'business_overview', 'the save for the first step is in flight');
    assert(!input('business_name'), 'the client is on the previous step');
    assert(!footer().includes('Saving'), 'the new step does not say Saving while the old save is in flight');
    await wait(1200);
    assert(!footer().includes('Saved') && !footer().includes('Saving'), 'the old save resolved: the new step does not say Saved');
    await act(async () => { root.unmount(); });

    console.log('--- 2. a failed Save and exit shows its message next to the button ---');
    root = await open();
    saveStatus = 500;
    await act(async () => { buttonByText('Save and exit')!.click(); });
    await wait(300);
    assert(!!buttonByText('Next') && !document.querySelector('[data-save-exit-screen]'), 'the client is still on the form');
    assert(footer().includes('Failed to save answers'), 'the error is rendered inside the footer with the button');
    assert(!footer().includes('Saved'), 'the footer does not say Saved');
    await act(async () => { root.unmount(); });

    console.log('--- 3. an edit on the new step during the old step save is saved ---');
    root = await open(undefined, undefined, 3);
    saveDelayMs = 1500;
    await type('success_definition', 'More signed cases');
    await act(async () => { buttonByText('Back')!.click(); });
    await wait(500);
    await type('business_name', 'Dana Walker LLP');
    saveDelayMs = 0;
    await wait(2800);
    assert(saves.some((x) => x.stepKey === 'business_overview' && x.answers.business_name === 'Dana Walker LLP'), 'the edit made while the first save was in flight reached the server');
    await act(async () => { root.unmount(); });
    root = await open();
    saveDelayMs = 1500;
    await type('business_name', 'First');
    await wait(1100);
    assert(saves.length === 1, 'the first autosave is in flight');
    await type('business_name', 'Second');
    await wait(3500);
    assert(saves.length === 2 && saves[1].answers.business_name === 'Second', 'an edit made during a save of the same step is saved after it');
    await act(async () => { root.unmount(); });

    console.log('--- 4. the new step buttons are not disabled by the old step save ---');
    root = await open(undefined, undefined, 3);
    saveDelayMs = 1500;
    await type('success_definition', 'More signed cases');
    await act(async () => { buttonByText('Back')!.click(); });
    await wait(500);
    assert(saves.length === 1 && !!input('business_name'), 'the old save is in flight and the client is on the new step');
    assert(!(buttonByText('Next') as HTMLButtonElement).disabled, 'Next is not disabled');
    assert(!(buttonByText('Save and exit') as HTMLButtonElement).disabled, 'Save and exit is not disabled');
    await wait(1500);
    await act(async () => { root.unmount(); });

    console.log('--- 5. no render of the new step says Saved after an awaited Next ---');
    root = await open(undefined, { physical_address: '1 Main St', business_phone: '(555) 010-1010' });
    let leaked = false;
    const watch = new win.MutationObserver(() => {
      if (!input('business_name') && footer().includes('Saved')) leaked = true;
    });
    watch.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
    await type('business_name', 'Walk Law Group LLP');
    await wait(1300);
    assert(footer().includes('Saved'), 'the first step shows Saved after its save');
    await type('business_name', 'Walk Law Group LLP 2');
    // Outside act, React runs passive effects in a later task, as a browser does, so a render that
    // still carries the old step's Saved is visible to the observer.
    g.IS_REACT_ACT_ENVIRONMENT = false;
    buttonByText('Next')!.click();
    await new Promise((r) => setTimeout(r, 4500));
    g.IS_REACT_ACT_ENVIRONMENT = true;
    watch.disconnect();
    assert(saves.length >= 2 && !input('business_name'), 'Next saved the step and moved on');
    assert(!leaked, 'Saved was never rendered on the new step, not even for one render');
    await act(async () => { root.unmount(); });

    console.log('--- 6. a failed save clears Saved and shows a plain message ---');
    root = await open();
    await type('business_name', 'Walk Law Group LLP');
    await wait(1300);
    assert(footer().includes('Saved'), 'the autosave succeeded: Saved');
    failNetwork = true;
    await act(async () => { buttonByText('Save and exit')!.click(); });
    await wait(300);
    assert(!footer().includes('Saved'), 'the failed save cleared Saved');
    assert(footer().includes("Couldn't save. Check your connection and try again.") && !footer().includes('Failed to fetch'), 'the footer shows the plain message, not the browser text');
    await act(async () => { root.unmount(); });

    console.log('--- 7. an edited pre-fill card stops saying We found ---');
    const overrides = {
      business_name: { label_override: 'We found your business name is "Walk Law Group". Is that correct?', ui_pattern: 'confirmation', original_label: 'Business Name' },
    };
    const prefill = { business_name: { suggested_value: 'Walk Law Group', confidence: 0.9, policy: 'autofill', evidence: [] } };
    root = await open({ prefill_map: prefill, question_overrides: overrides }, { business_name: 'Walk Law Group', physical_address: '1 Main St' });
    assert(document.body.textContent!.includes('We found your business name is "Walk Law Group"'), 'a value equal to the suggestion keeps the We found wording');
    await act(async () => { root.unmount(); });
    root = await open({ prefill_map: prefill, question_overrides: overrides }, { business_name: 'Clixsy Test Co', physical_address: '1 Main St' });
    assert(document.body.textContent!.includes('Clixsy Test Co') && !document.body.textContent!.includes('We found your business name'), 'an edited value gets the neutral question');
    await act(async () => { root.unmount(); });
  } finally {
    console.error = origError;
    globalThis.fetch = realFetch;
  }
  console.log('[[SUITE-END]] sections=7');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
