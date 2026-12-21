// Run: npx tsx src/components/onboarding/continue-manually.test.ts
//
// D14.01. The real Wizard, step 1, in a DOM: when "Analyze my site" fails, the
// "Continue manually" button must dismiss the scan panel and leave the form
// usable. Covers an unreachable site (the scan ends 'failed'), an address the
// server rejects (400), and a dropped connection. fetch is stubbed; nothing
// touches the network.

import { JSDOM } from 'jsdom';
import { createElement, act } from 'react';
import { createRoot } from 'react-dom/client';
import { INVALID_ADDRESS_MESSAGE } from '../../lib/siteIntelligence/normalise-url';

console.log('[[SUITE-CONTRACT]] sections=3');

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

async function scenario(label: string, routes: Record<string, Reply>, expectedMessage: string | null) {
  console.log(`--- ${label} ---`);
  stubFetch(routes);
  const { default: Wizard } = await import('./Wizard');
  const host = document.getElementById('root')!;
  host.innerHTML = '';
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(Wizard, {
      token: 'tok-test',
      initialStep: 0,
      initialAnswers: { primary_contact: { answers: { website_url: 'cellinolaw.com' }, completed: false } },
      sessionStatus: 'draft',
      flowVersion: 'v2',
      welcomeWizardSeen: true,
    }));
  });
  await settle();

  const analyze = buttonByText('Analyze my site');
  assert(!!analyze && !analyze.disabled, 'step 1 shows the enabled "Analyze my site" button');
  await act(async () => { analyze!.click(); });
  await settle();
  await settle();

  assert(text().includes("Couldn't analyze your website."), 'the scan panel shows the failure');
  if (expectedMessage) assert(text().includes(expectedMessage), `the failure says: ${expectedMessage}`);
  const manual = buttonByText('Continue manually');
  assert(!!manual, '"Continue manually" is offered');

  await act(async () => { manual!.click(); });
  await settle();

  assert(!text().includes("Couldn't analyze your website."), 'the failure panel is dismissed');
  assert(!buttonByText('Continue manually') && !buttonByText('Try again'), 'no failure buttons remain');
  const url = document.querySelector<HTMLInputElement>('input[name="website_url"], #website_url');
  assert(!!url && !url.disabled && !url.readOnly && url.value === 'cellinolaw.com', 'the website field is enabled and keeps what the client typed');
  const fields = [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input:not([type=hidden]), textarea')];
  assert(fields.length > 0 && fields.every((f) => !f.disabled && !f.readOnly), `all ${fields.length} form fields are usable`);
  assert(!!buttonByText('Analyze my site'), 'the client can still choose to scan again');

  await act(async () => { root.unmount(); });
}

async function main() {
  const origError = console.error;
  console.error = (...a: unknown[]) => { if (!String(a[0]).includes('not wrapped in act')) origError(...a); };
  try {
    await scenario(
      'unreachable site: the scan ends failed',
      {
        '/api/public/site-intelligence/analyze': () => json(200, { success: true, recordId: 'rec-1', status: 'queued' }),
        '/api/public/site-intelligence/status': () => json(200, { status: 'failed', error: "We couldn't reach cellinolaw.com. Check the address, or continue manually." }),
      },
      "We couldn't reach cellinolaw.com.",
    );
    await scenario(
      'invalid address: the server answers 400',
      { '/api/public/site-intelligence/analyze': () => json(400, { error: INVALID_ADDRESS_MESSAGE }) },
      INVALID_ADDRESS_MESSAGE,
    );
    await scenario(
      'dropped connection: the request itself fails',
      { '/api/public/site-intelligence/analyze': () => { throw new TypeError('fetch failed'); } },
      null,
    );
  } finally {
    console.error = origError;
    globalThis.fetch = realFetch;
  }
  console.log('[[SUITE-END]] sections=3');
  process.exit(process.exitCode ?? 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
