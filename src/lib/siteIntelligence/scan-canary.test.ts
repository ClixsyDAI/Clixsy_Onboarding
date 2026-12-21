// Run: npx tsx src/lib/siteIntelligence/scan-canary.test.ts
//
// D14.06. The daily cellinolaw.com canary: pass and fail verdicts with the scan
// mocked, the record always deleted, and the endpoint refusing a caller with no
// bearer. Nothing touches the network.

process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://supabase.test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test-key';
process.env.SHARED_INTEGRATION_BEARER_TOKEN = 'canary-test-bearer';

import { runScanCanary, type CanaryDeps } from './scan-canary';
import type { SiteIntelligenceRecord } from './schemas';

function assert(cond: boolean, label: string) {
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${label}`);
  if (!cond) process.exitCode = 1;
}

const loc = { name: 'Buffalo', type: 'city' as const, confidence: 0.9, evidence: [] };
const svc = { name: 'Car accidents', confidence: 0.9, evidence: [] };

function record(over: Omit<Partial<SiteIntelligenceRecord>, 'insights'> & { insights?: Record<string, unknown> }): SiteIntelligenceRecord {
  const { insights: insightOver, ...rest } = over;
  return {
    id: 'rec-1',
    website_url: 'https://www.cellinolaw.com/',
    domain: 'cellinolaw.com',
    status: 'completed',
    started_at: null,
    completed_at: null,
    providers_used: { firecrawl: true, wappalyzer: false, builtwith: false, pagespeed: true },
    branding: null,
    insights: {
      brand_name: 'Cellino Law',
      primary_services: [svc],
      secondary_services: [],
      primary_locations: [loc],
      secondary_locations: [],
      focus_themes: [],
      social_links: [],
      key_pages: [],
      contact_public: { phone: '(716) 555-0100' },
      ...(insightOver ?? {}),
    },
    tech_stack: null,
    metrics: { performance_score: 71 },
    prefill_map: null,
    question_overrides: null,
    evidence: [],
    error: null,
    created_at: '',
    ...rest,
  } as unknown as SiteIntelligenceRecord;
}

function deps(over: Partial<CanaryDeps> & { rec?: SiteIntelligenceRecord | null }): { d: CanaryDeps; removed: string[] } {
  const removed: string[] = [];
  const rec = 'rec' in over ? over.rec : record({});
  const d: CanaryDeps = {
    create: async () => 'rec-1',
    run: async () => {},
    get: async () => rec ?? null,
    remove: async (id) => { removed.push(id); },
    ...over,
  };
  return { d, removed };
}

async function main() {
  console.log('[[SUITE-CONTRACT]] sections=6');

  console.log('1. a complete scan passes');
  {
    const { d, removed } = deps({});
    const v = await runScanCanary(d);
    assert(v.ok === true, 'ok');
    assert(v.businessName === 'Cellino Law' && v.phone === '(716) 555-0100', 'name and phone reported');
    assert(v.locations === 1 && v.services === 1, 'location and service counts');
    assert(v.pageSpeed === 'ok', 'PageSpeed ok');
    assert(removed.join() === 'rec-1', 'record deleted');
  }

  console.log('2. PageSpeed unavailable does not fail the canary but is reported');
  {
    const { d } = deps({ rec: record({ metrics: null }) });
    const v = await runScanCanary(d);
    assert(v.ok === true && v.pageSpeed === 'unavailable', 'ok with pageSpeed unavailable');
  }

  console.log('3. a failed scan record fails with its cause');
  {
    const { d, removed } = deps({
      rec: record({
        status: 'failed',
        error: "Our website scanner isn't available right now.",
        evidence: [{ source_url: 'https://www.cellinolaw.com/', excerpt: 'Scan failed [scanner_unavailable]: v1 endpoint gone (410)' }],
      }),
    });
    const v = await runScanCanary(d);
    assert(v.ok === false && v.failure === 'scan_failed', 'scan_failed');
    assert((v.cause ?? '').includes('v1 endpoint gone'), 'cause carries the staff detail');
    assert(removed.length === 1, 'record deleted on failure');
  }

  console.log('4. wrong content fails: name, phone, location each checked');
  {
    const wrongName = await runScanCanary(deps({ rec: record({ insights: { brand_name: 'Invalid Domain Xyz' } }) }).d);
    assert(!wrongName.ok && wrongName.failure === 'wrong_content' && /Cellino/.test(wrongName.cause ?? ''), 'wrong business name');
    const noPhone = await runScanCanary(deps({ rec: record({ insights: { contact_public: {} } }) }).d);
    assert(!noPhone.ok && /phone/.test(noPhone.cause ?? ''), 'no phone');
    const noLoc = await runScanCanary(deps({ rec: record({ insights: { primary_locations: [] } }) }).d);
    assert(!noLoc.ok && /locations/.test(noLoc.cause ?? ''), 'no locations');
  }

  console.log('5. timeout, throwing scan, missing record and create failure');
  {
    const slow = deps({ run: () => new Promise<void>(() => {}), deadlineMs: 20 });
    const t = await runScanCanary(slow.d);
    assert(!t.ok && t.failure === 'timeout', 'timeout');
    assert(slow.removed.length === 1, 'record deleted after timeout');
    const thrown = await runScanCanary(deps({ run: async () => { throw new Error('boom'); } }).d);
    assert(!thrown.ok && thrown.failure === 'scan_failed' && thrown.cause === 'boom', 'throwing scan');
    const none = await runScanCanary(deps({ rec: null }).d);
    assert(!none.ok && none.failure === 'no_record', 'missing record');
    const noCreate = deps({ create: async () => { throw new Error('db down'); } });
    const c = await runScanCanary(noCreate.d);
    assert(!c.ok && c.failure === 'create_failed' && noCreate.removed.length === 0, 'create failure, nothing to delete');
    const delFail = await runScanCanary(deps({ remove: async () => { throw new Error('x'); } }).d);
    assert(delFail.ok === true, 'a failed delete does not change the verdict');
  }

  console.log('6. the endpoint refuses a caller without the bearer');
  {
    const { POST } = await import('@/app/api/admin/scan-canary/route');
    let fetched = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => { fetched++; return new Response('[]'); }) as typeof fetch;
    const { NextRequest } = await import('next/server');
    const none = await POST(new NextRequest('http://localhost/api/admin/scan-canary', { method: 'POST' }));
    const wrong = await POST(new NextRequest('http://localhost/api/admin/scan-canary', { method: 'POST', headers: { Authorization: 'Bearer nope' } }));
    globalThis.fetch = realFetch;
    assert(none.status === 401, 'no bearer gives 401');
    assert(wrong.status === 401, 'wrong bearer gives 401');
    assert(fetched === 0, 'nothing was created or fetched');
  }

  console.log('[[SUITE-END]] sections=6');
}

main().catch((e) => { console.error(e); process.exit(1); });
