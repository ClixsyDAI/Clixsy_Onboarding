// Run: npx tsx src/components/onboarding/save-race.test.ts
//
// D14.15 fix round 1. The real Wizard in a DOM.
// 1. A save that resolves after the client has left the step does not mark the new step Saved or Saving.
// 2. A failed Save and exit shows its message in the footer, next to the button.
// fetch is stubbed; nothing touches the network.

import { JSDOM } from 'jsdom';
import { createElement, act } from 'react';

console.log('[[SUITE-CONTRACT]] sections=2');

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

type Save = { stepKey: string };
let saves: Save[] = [];
const realFetch = globalThis.fetch;
let saveStatus = 200;
let saveDelayMs = 0;
function stubFetch() {
  saves = [];
  saveStatus = 200;
  saveDelayMs = 0;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const path = new URL(String(input), 'http://localhost').pathname;
    if (path === '/api/public/onboarding/save-step') {
      saves.push(JSON.parse(String(init?.body)));
      if (saveDelayMs) await new Promise((r) => setTimeout(r, saveDelayMs));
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
    }));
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
  } finally {
    console.error = origError;
    globalThis.fetch = realFetch;
  }
  console.log('[[SUITE-END]] sections=2');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
