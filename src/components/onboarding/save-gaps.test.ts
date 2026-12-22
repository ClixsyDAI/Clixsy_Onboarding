// Run: npx tsx src/components/onboarding/save-gaps.test.ts
//
// D14.15. The real Wizard in a DOM, on a step the site scan pre-filled.
// 1. Save and exit saves the open step (pre-fills accepted, not completed) and leaves the form.
// 2. A failed Save and exit stays on the form, shows the error, and shows no Saved.
// 3. The name and phone confirmation cards show the Suggested line while the value is an unsaved pre-fill.
// 4. The footer says Saved only after a save succeeded, and not on a step opened afterwards.
// fetch is stubbed; nothing touches the network.

import { JSDOM } from 'jsdom';
import { createElement, act } from 'react';

console.log('[[SUITE-CONTRACT]] sections=4');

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

async function open(questionOverrides?: Record<string, { label_override: string; help_override?: string; ui_pattern: 'confirmation' | 'default'; original_label: string }>) {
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
      siteIntelligence: { prefill_map: prefillMap, question_overrides: questionOverrides },
    }));
  });
  await wait(3200);
  return root;
}

const overrides: Record<string, { label_override: string; ui_pattern: 'confirmation' | 'default'; original_label: string }> = {
  business_name: { label_override: 'We found your business name is "Walk Law Group". Is that correct?', ui_pattern: 'confirmation', original_label: 'Business Name' },
  business_phone: { label_override: 'We found "(555) 010-1010" on your website. Is that your main business line?', ui_pattern: 'confirmation', original_label: 'Main Business Phone' },
};
const footer = () => document.querySelector('footer')?.textContent ?? '';
const exitScreen = () => !!document.querySelector('[data-save-exit-screen]');

async function main() {
  const origError = console.error;
  console.error = (...a: unknown[]) => { if (!String(a[0]).includes('not wrapped in act')) origError(...a); };
  try {
    console.log('--- 1. Save and exit saves the open step and leaves the form ---');
    let root = await open();
    assert(!!buttonByText('Save and exit'), 'a visible Save and exit button is in the footer');
    await act(async () => { buttonByText('Save and exit')!.click(); });
    await wait(300);
    assert(saves.length === 1 && saves[0].stepKey === 'business_overview', 'one save-step request for the open step');
    assert(saves[0]?.completed === false, 'the step is saved as not completed');
    assert(saves[0]?.answers?.business_name === 'Walk Law Group' && saves[0]?.answerSources?.business_name === 'accepted_prefill' && saves[0]?.answerSources?.business_phone === 'accepted_prefill', 'the pre-fills are saved with the Next rules: accepted_prefill');
    assert(exitScreen() && text().includes('Your progress is saved'), 'the form is replaced by a "progress is saved" screen');
    assert(!buttonByText('Next'), 'the form is gone');
    await act(async () => { root.unmount(); });

    console.log('--- 2. a failed Save and exit stays on the form ---');
    root = await open();
    saveStatus = 500;
    await act(async () => { buttonByText('Save and exit')!.click(); });
    await wait(300);
    assert(saves.length === 1, 'it tried to save once');
    assert(!exitScreen() && !!buttonByText('Next'), 'the client is still on the form');
    assert(text().includes('Failed to save answers'), 'the error is shown');
    assert(!footer().includes('Saved'), 'the footer does not say Saved');
    await act(async () => { root.unmount(); });

    console.log('--- 3. the confirmation cards show the Suggested line ---');
    root = await open(overrides);
    assert(text().includes('We found your business name is') && text().includes('We found "(555) 010-1010"'), 'the name and phone cards are showing');
    assert(hint('business_name') && hint('business_phone'), 'both cards carry the Suggested from your website line');
    assert(!hint('physical_address'), 'a field that was saved is not marked');
    await act(async () => { buttonByText("Yes, that's correct")!.click(); });
    assert(hint('business_name'), 'confirming a card does not remove the line: it is still unsaved');
    await act(async () => { buttonByText('Change')!.click(); });
    await act(async () => { buttonByText('No, let me edit')!.click(); });
    await type('business_name', 'Walk Law Group LLP');
    await wait(1300);
    assert(!hint('business_name') && hint('business_phone'), 'the line goes once that value is typed and saved; the other card keeps it');
    await act(async () => { root.unmount(); });

    console.log('--- 4. Saved appears only after a real save ---');
    root = await open();
    await wait(1300);
    assert(saves.length === 0 && !footer().includes('Saved'), 'opening a step with pre-fills: nothing saved, no Saved');
    await type('business_name', 'Walk Law Group LLP');
    assert(!footer().includes('Saved'), 'typing before the save has happened: no Saved');
    await wait(1300);
    assert(saves.length === 1 && footer().includes('Saved'), 'after the save succeeds: Saved');
    await act(async () => { buttonByText('Back')!.click(); });
    await wait(1300);
    assert(!input('business_name') && !footer().includes('Saved'), 'on the next step opened, Saved is gone');
    await act(async () => { root.unmount(); });
    root = await open();
    saveStatus = 500;
    await type('business_name', 'Walk Law Group LLP');
    await wait(1300);
    assert(saves.length === 1 && !footer().includes('Saved'), 'a save that failed never shows Saved');
    await act(async () => { root.unmount(); });
  } finally {
    console.error = origError;
    globalThis.fetch = realFetch;
  }
  console.log('[[SUITE-END]] sections=4');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
