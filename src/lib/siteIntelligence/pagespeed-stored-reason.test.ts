// Run: npx tsx src/lib/siteIntelligence/pagespeed-stored-reason.test.ts (also collected by `npm test`)
//
// A whole scan with PageSpeed failing for each cause (or with no key at all):
// the scan still completes and the record written to the database carries
// metrics.pagespeed_unavailable_reason for that cause. fetch is stubbed.

process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://supabase.test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test-key';
process.env.FIRECRAWL_API_KEY = 'fc-test-key-not-real';
delete process.env.WAPPALYZER_API_KEY;
delete process.env.BUILTWITH_API_KEY;

import assert from 'node:assert/strict';
import { promises as dns } from 'node:dns';

const realFetch = globalThis.fetch;
const realLookup = dns.lookup;
const realError = console.error;
const realWarn = console.warn;

const MD =
  '# Cellino Law\n\nWe fight for injured people across Northern California. Cellino Law is a Sacramento personal injury firm that represents people hurt in car accidents and truck accidents, and families dealing with a wrongful death. ' +
  'Our offices serve Sacramento and Fresno. Call (916) 555-0123 or email info@cellinolaw.com for a free consultation about your case, and we will explain every option available to you.';

type Pagespeed = (() => Response) | Error;

async function scan(key: string | null, pagespeed: Pagespeed): Promise<{ status?: string; metrics?: Record<string, unknown> }> {
  if (key) process.env.PAGESPEED_API_KEY = key; else delete process.env.PAGESPEED_API_KEY;
  let completed: { status?: string; metrics?: Record<string, unknown> } = {};
  const j = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } });
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('http://supabase.test')) {
      if (init?.method === 'PATCH') {
        const b = JSON.parse(String(init.body));
        if (b.status === 'completed') completed = b;
        return new Response(null, { status: 204 });
      }
      return j(200, { id: 'rec-1', website_url: 'https://www.cellinolaw.com', status: 'running' });
    }
    if (url.includes('pagespeedonline')) {
      if (pagespeed instanceof Error) throw pagespeed;
      return pagespeed();
    }
    if (url.endsWith('/v2/map')) return j(200, { success: true, links: [] });
    return j(200, {
      success: true,
      data: {
        markdown: MD,
        rawHtml: '<html><head><title>Cellino Law</title></head><body><h1>Cellino Law</h1></body></html>',
        links: [],
        json: { business_name: 'Cellino Law', primary_services: ['Car Accident Law'], locations_cities: ['Sacramento'] },
        metadata: { title: 'Cellino Law | Personal Injury Attorneys in Sacramento, CA', ogSiteName: 'Cellino Law', sourceURL: 'https://www.cellinolaw.com', statusCode: 200 },
      },
    });
  }) as typeof fetch;
  const { runSiteAnalysis } = await import('./analyze');
  await runSiteAnalysis('rec-1');
  return completed;
}

async function main() {
  console.error = () => {};
  console.warn = () => {};
  dns.lookup = (async () => ({ address: '203.0.113.9', family: 4 })) as unknown as typeof dns.lookup;

  const cases: Array<[string, string | null, Pagespeed, string]> = [
    ['a timeout', 'k', new DOMException('timed out', 'TimeoutError'), 'timeout'],
    ['an HTTP 429', 'k', () => new Response('{}', { status: 429 }), 'rate_limit'],
    ['an HTTP 400', 'k', () => new Response('{}', { status: 400 }), 'api_error'],
    ['an HTTP 500', 'k', () => new Response('{}', { status: 500 }), 'api_error'],
    ['a dropped connection', 'k', new TypeError('fetch failed'), 'network'],
    ['no key configured', null, new Error('never called'), 'not_configured'],
  ];
  for (const [label, key, behaviour, reason] of cases) {
    const record = await scan(key, behaviour);
    assert.equal(record.status, 'completed', `${label}: the scan still completes`);
    assert.equal(record.metrics?.pagespeed_unavailable, true, `${label}: the record says PageSpeed is unavailable`);
    assert.equal(record.metrics?.pagespeed_unavailable_reason, reason, `${label}: the stored reason is ${reason}`);
  }

  const good = await scan('k', () => new Response(JSON.stringify({ lighthouseResult: { categories: { performance: { score: 0.9 } }, audits: {} } }), { status: 200 }));
  assert.equal(good.metrics?.performance_score, 90, 'a working PageSpeed run stores its score');
  assert.equal(good.metrics?.pagespeed_unavailable, undefined, 'and no unavailable flag or reason');
  assert.equal(good.metrics?.pagespeed_unavailable_reason, undefined);

  dns.lookup = realLookup;
  globalThis.fetch = realFetch;
  console.error = realError;
  console.warn = realWarn;
  delete process.env.PAGESPEED_API_KEY;
  console.log('pagespeed-stored-reason: all passed');
}

main().catch((e) => { console.error = realError; console.error(e); process.exit(1); });
