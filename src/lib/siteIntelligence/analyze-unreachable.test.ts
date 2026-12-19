// Run: npx tsx src/lib/siteIntelligence/analyze-unreachable.test.ts
//
// D14.01. runSiteAnalysis end to end for a domain that does not exist: the
// record the wizard polls must say we could not reach the site, never that
// our scanner is down. Supabase and Firecrawl are stubbed at fetch; DNS is
// stubbed on node:dns. Nothing touches the network or spends a credit.

process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://supabase.test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test-key';
process.env.FIRECRAWL_API_KEY = 'fc-test-key-not-real';
delete process.env.WAPPALYZER_API_KEY;
delete process.env.BUILTWITH_API_KEY;
delete process.env.PAGESPEED_API_KEY;

import { promises as dns } from 'node:dns';

function assert(cond: boolean, label: string) {
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${label}`);
  if (!cond) process.exitCode = 1;
}

const realFetch = globalThis.fetch;
const realLookup = dns.lookup;

interface Outcome { firecrawlCalls: number; failedUpdate: { status?: string; error?: string } | null }

function stubWorld(
  website: string,
  firecrawl: (url: string) => { status: number; body: unknown },
): Outcome {
  const out: Outcome = { firecrawlCalls: 0, failedUpdate: null };
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const json = (status: number, body: unknown) =>
      new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.startsWith('http://supabase.test')) {
      if (init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body)) as { status?: string; error?: string };
        if (body.status === 'failed') out.failedUpdate = body;
        return new Response(null, { status: 204 });
      }
      return json(200, { id: 'rec-1', website_url: website, status: 'running' });
    }
    out.firecrawlCalls++;
    const r = firecrawl(url);
    return json(r.status, r.body);
  }) as typeof fetch;
  return out;
}

const DNS_BODY = { success: false, code: 'SCRAPE_DNS_RESOLUTION_ERROR', error: 'DNS resolution error for nonexistent-d1401-check.com. Please check the domain.' };

async function main() {
  const { runSiteAnalysis } = await import('./analyze');
  const origError = console.error;
  const origWarn = console.warn;
  console.error = () => {};
  console.warn = () => {};

  try {
    console.log('--- a domain with no DNS record: no scan, "couldn\'t reach" message ---');
    {
      dns.lookup = (async () => {
        throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
      }) as unknown as typeof dns.lookup;
      const out = stubWorld('https://nonexistent-d1401-check.invalid', () => ({ status: 200, body: DNS_BODY }));
      await runSiteAnalysis('rec-1');
      assert(out.firecrawlCalls === 0, 'Firecrawl is never called');
      assert(out.failedUpdate?.status === 'failed', 'record marked failed');
      assert(out.failedUpdate?.error === "We couldn't reach nonexistent-d1401-check.invalid. Check the address, or continue manually.", `message names the host (got ${out.failedUpdate?.error})`);
    }

    console.log('--- DNS check inconclusive, Firecrawl answers 200 success:false for a dead domain ---');
    {
      dns.lookup = (async () => {
        throw Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' });
      }) as unknown as typeof dns.lookup;
      const out = stubWorld('HTTPS://Nonexistent-D1401-Check.com/', (url) =>
        url.endsWith('/v2/map') ? { status: 408, body: { success: false, code: 'MAP_TIMEOUT', error: 'Map timed out' } } : { status: 200, body: DNS_BODY },
      );
      await runSiteAnalysis('rec-1');
      assert(out.firecrawlCalls > 0, 'the scan was attempted');
      assert(out.failedUpdate?.error === "We couldn't reach nonexistent-d1401-check.com. Check the address, or continue manually.", `message is could-not-reach (got ${out.failedUpdate?.error})`);
      assert(!/scanner/i.test(out.failedUpdate?.error ?? ''), 'does not blame the scanner');
    }

    console.log('--- a genuine scanner fault still says so ---');
    {
      dns.lookup = (async () => ({ address: '93.184.216.34', family: 4 })) as unknown as typeof dns.lookup;
      const out = stubWorld('example.com', () => ({ status: 200, body: { success: false, error: 'something odd' } }));
      await runSiteAnalysis('rec-1');
      assert(/scanner isn't available/.test(out.failedUpdate?.error ?? ''), `scanner message kept for an unrecognised fault (got ${out.failedUpdate?.error})`);
    }
  } finally {
    console.error = origError;
    console.warn = origWarn;
    globalThis.fetch = realFetch;
    dns.lookup = realLookup;
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
