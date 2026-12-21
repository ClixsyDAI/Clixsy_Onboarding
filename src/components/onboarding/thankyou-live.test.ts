// Run: npx tsx src/components/onboarding/thankyou-live.test.ts
//
// D14.02. The real Wizard, mounted UNSUBMITTED on its last step: pressing Submit
// must switch to the thank-you page in the same mount, and that page must offer
// both "Edit your answers" (?view=edit) and "Update account access" with no
// remount or reload. fetch is stubbed; nothing touches the network.

import { JSDOM } from 'jsdom';
import { createElement, act } from 'react';
import { createRoot } from 'react-dom/client';
import { onboardingStepsV2 } from '../../lib/onboarding/steps-v2';
import { getMissingRequiredFieldsV2 } from '../../lib/onboarding/steps-v2';

console.log('[[SUITE-CONTRACT]] sections=1');

function assert(cond: boolean, label: string) {
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${label}`);
  if (!cond) process.exitCode = 1;
}

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
const g = globalThis as Record<string, unknown>;
for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLButtonElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'MutationObserver', 'SVGElement']) {
  const v = (dom.window as unknown as Record<string, unknown>)[k];
  if (v !== undefined) Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
}
g.IS_REACT_ACT_ENVIRONMENT = true;
const win = dom.window as unknown as Window & typeof globalThis;
win.scrollTo = (() => {}) as typeof win.scrollTo;
(win.HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {};
(win as unknown as { matchMedia: unknown }).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
(win as unknown as { ResizeObserver: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
(g as { ResizeObserver: unknown }).ResizeObserver = (win as unknown as { ResizeObserver: unknown }).ResizeObserver;
(win.HTMLCanvasElement.prototype as unknown as { getContext: () => unknown }).getContext = () => ({ clearRect() {}, fillRect() {}, save() {}, restore() {}, translate() {}, rotate() {}, scale() {}, beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, fill() {}, ellipse() {}, arc() {}, setTransform() {} });
g.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } };
(g as { matchMedia: unknown }).matchMedia = (win as unknown as { matchMedia: unknown }).matchMedia;

type Reply = () => Response | Promise<Response>;
const realFetch = globalThis.fetch;
function stubFetch(routes: Record<string, Reply>) {
  globalThis.fetch = (async (input: unknown) => {
    const path = new URL(String(input), 'http://localhost').pathname;
    const reply = routes[path];
    if (!reply) return new Response('{}', { status: 200 });
    return reply();
  }) as typeof fetch;
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const text = () => document.body.textContent ?? '';
const buttonByText = (t: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === t);
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });


function fill(): Record<string, Record<string, unknown>> {
  const answers: Record<string, Record<string, unknown>> = {};
  for (let pass = 0; pass < 5; pass++) {
    for (const m of getMissingRequiredFieldsV2(answers, 'law_firm')) {
      const field = onboardingStepsV2[m.stepIndex].fields.find((f) => f.name === m.fieldName)!;
      const first = field.options?.[0]?.value ?? 'x';
      const value = field.type === 'checkbox' ? true
        : field.type === 'email' ? 'a@example.com'
        : field.type === 'multiselect' ? [first]
        : field.type === 'repeating' ? [{ x: 'x' }]
        : field.type === 'select' || field.type === 'radio' ? first
        : field.type === 'url' ? 'https://example.com'
        : 'x';
      (answers[m.stepKey] ??= {})[m.fieldName] = value;
    }
  }
  return answers;
}

async function main() {
  const origError = console.error;
  console.error = (...a: unknown[]) => { if (!String(a[0]).includes('not wrapped in act')) origError(...a); };
  try {
    console.log('--- first submit: unsubmitted wizard to thank-you page, one mount ---');
    const calls: string[] = [];
    stubFetch({
      '/api/public/onboarding/save-step': () => { calls.push('save-step'); return json(200, { success: true }); },
      '/api/public/onboarding/submit': () => { calls.push('submit'); return json(200, { success: true }); },
    });
    const { default: Wizard } = await import('./Wizard');
    const host = document.getElementById('root')!;
    const root = createRoot(host);
    const complete = fill();
    const initialAnswers: Record<string, { answers: Record<string, unknown>; completed: boolean }> = {};
    for (const [k, v] of Object.entries(complete)) initialAnswers[k] = { answers: v, completed: true };
    const lastStep = onboardingStepsV2.length - 1;
    await act(async () => {
      root.render(createElement(Wizard, {
        token: 'tok-live',
        initialStep: lastStep,
        initialAnswers,
        sessionStatus: 'in_progress',
        flowVersion: 'v2',
        welcomeWizardSeen: true,
      }));
    });
    await settle();

    const marker = document.createElement('i');
    host.appendChild(marker);
    await act(async () => { await new Promise((r) => setTimeout(r, 2600)); });
    const submit = buttonByText('Submit');
    assert(!!submit && !submit.disabled, 'the last step shows an enabled Submit button');
    assert(!text().includes('Edit your answers'), 'before the submit there is no thank-you page');

    await act(async () => { submit!.click(); });
    await settle();
    await settle();

    assert(calls.includes('submit'), 'the click called the submit route');
    const links = [...document.querySelectorAll('a')];
    const edit = links.find((a) => a.textContent?.includes('Edit your answers'));
    assert(!!edit && edit.getAttribute('href') === '/onboarding/tok-live?view=edit', '"Edit your answers" links to ?view=edit');
    assert(text().includes('Update account access'), '"Update account access" is offered');
    assert(marker.isConnected, 'same mount: nothing was remounted or reloaded');
    await act(async () => { root.unmount(); });
  } finally {
    console.error = origError;
    globalThis.fetch = realFetch;
  }
  console.log('[[SUITE-END]] sections=1');
  process.exit(process.exitCode ?? 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
