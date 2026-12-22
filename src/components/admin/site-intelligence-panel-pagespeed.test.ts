// Run: npx tsx src/components/admin/site-intelligence-panel-pagespeed.test.ts (also collected by `npm test`)
//
// The real admin panel, rendered once per stored PageSpeed cause: the scores
// area must show that cause's message, never another's.

import { JSDOM } from 'jsdom';
import { createElement, act } from 'react';
import { createRoot } from 'react-dom/client';
import { PAGESPEED_FAILURE_REASONS, pageSpeedUnavailableMessage } from '../../lib/siteIntelligence/pagespeed-message';

console.log('[[SUITE-CONTRACT]] sections=1');

function assert(cond: boolean, label: string) {
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${label}`);
  if (!cond) process.exitCode = 1;
}

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
const g = globalThis as Record<string, unknown>;
for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'getComputedStyle']) {
  const v = (dom.window as unknown as Record<string, unknown>)[k];
  if (v !== undefined) Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
}
g.IS_REACT_ACT_ENVIRONMENT = true;

function record(metrics: Record<string, unknown>) {
  return {
    id: 'r1', status: 'completed', website_url: 'https://example.com', domain: 'example.com',
    insights: { brand_name: 'Acme' }, metrics, prefill_count: 0, autofill_count: 0, suggest_count: 0,
  };
}

async function render(metrics: Record<string, unknown>): Promise<string> {
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    const body = url.includes('/status') ? record(metrics) : { success: true, recordId: 'r1', status: 'queued' };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const { default: Panel } = await import('./SiteIntelligencePanel');
  const root = document.getElementById('root')!;
  root.innerHTML = '';
  const reactRoot = createRoot(root);
  await act(async () => { reactRoot.render(createElement(Panel, { websiteUrl: 'https://example.com' })); });
  const button = Array.from(root.querySelectorAll('button')).find((b) => /Analyze Website/.test(b.textContent ?? ''))!;
  await act(async () => { button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  const text = root.textContent ?? '';
  await act(async () => { reactRoot.unmount(); });
  return text;
}

async function main() {
  const seen = new Set<string>();
  for (const reason of PAGESPEED_FAILURE_REASONS) {
    const text = await render({ pagespeed_unavailable: true, pagespeed_unavailable_reason: reason });
    const message = pageSpeedUnavailableMessage(reason);
    assert(text.includes('PageSpeed scores unavailable for this scan.'), `${reason}: the unavailable notice is shown`);
    assert(text.includes(message), `${reason}: the panel shows "${message}"`);
    for (const other of PAGESPEED_FAILURE_REASONS) {
      if (other !== reason) assert(!text.includes(pageSpeedUnavailableMessage(other)), `${reason}: does not show the ${other} message`);
    }
    seen.add(message);
  }
  assert(seen.size === PAGESPEED_FAILURE_REASONS.length, 'every reason renders a different message');

  const legacy = await render({ pagespeed_unavailable: true });
  assert(legacy.includes(pageSpeedUnavailableMessage(undefined)) && !/in time/.test(legacy), 'a record with no stored cause gets the neutral message');
  const scored = await render({ performance_score: 90 });
  assert(!scored.includes('PageSpeed scores unavailable'), 'scores present: no unavailable notice');
}

main().then(() => console.log('[[SUITE-END]] sections=1')).catch((e) => { console.error(e); process.exit(1); });
