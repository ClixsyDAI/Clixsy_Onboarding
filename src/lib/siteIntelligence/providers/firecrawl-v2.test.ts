// Run: npx tsx src/lib/siteIntelligence/providers/firecrawl-v2.test.ts
//
// D14.01. Firecrawl removed its v1 API (HTTP 410), and the scan swallowed the
// 410s and blamed the client's website. This file holds three claims:
//   1. every call is v2: URLs, request bodies, and parsing of v2 response
//      shapes (fixtures follow https://docs.firecrawl.dev/migrate-to-v2 and
//      /features/llm-extract): map links are objects, the extraction is a
//      `json` format object with its result in data.json
//   2. each failure Firecrawl can answer with is classified to the right
//      cause, and the message the client would see matches it and names no
//      vendor, status code or key
//   3. every outbound call carries a time limit
// fetch is stubbed; nothing here touches the network or spends a credit.

import { DNS_CHECK_TIMEOUT_MS } from '../reachability';
import { FirecrawlProvider, buildMapBody, buildHomepageScrapeBody, buildPageScrapeBody, parseMapLinks, FIRECRAWL_LIMITS } from './firecrawl';
import { ScanError, classifyFirecrawlHttp, classifyFetchFailure, clientMessageFor, failureRecordFields, toScanError, SCAN_CONNECTION_MESSAGE } from '../scan-errors';

function assert(cond: boolean, label: string) {
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${label}`);
  if (!cond) process.exitCode = 1;
}

process.env.FIRECRAWL_API_KEY = 'fc-test-key-not-real';

interface Call { url: string; body: Record<string, unknown>; signal: AbortSignal | undefined; auth: string }
type Responder = (url: string, body: Record<string, unknown>) => { status: number; body: unknown } | Error;

const realFetch = globalThis.fetch;
function stubFetch(responder: Responder): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (String((init?.headers as Record<string, string> | undefined)?.['user-agent'] ?? '').includes('ClixsyOnboardingScan')) return new Response('', { status: 404 });
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push({
      url,
      body,
      signal: init?.signal ?? undefined,
      auth: String((init?.headers as Record<string, string>)?.Authorization ?? ''),
    });
    const r = responder(url, body);
    if (r instanceof Error) throw r;
    return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body), { status: r.status });
  }) as typeof fetch;
  return calls;
}

// ---- v2 fixtures -------------------------------------------------------

const HOME_HTML = `<html><head><title>Cellino Law | Personal Injury Attorneys in Sacramento, CA</title>
<meta name="theme-color" content="#1a2b3c"></head><body>
<header><a href="tel:+19165550123">(916) 555-0123</a></header><h1>Sacramento Injury Lawyers</h1></body></html>`;

const MAP_FIXTURE = {
  success: true,
  links: [
    { url: 'https://www.cellinolaw.com/', title: 'Home', description: 'Home page' },
    { url: 'https://www.cellinolaw.com/about-us/', title: 'About', description: 'About us' },
    { url: 'https://www.cellinolaw.com/practice-areas/', title: 'Practice areas' },
    { url: 'https://www.cellinolaw.com/contact/' },
    { url: 'https://blog.other.com/x' },
  ],
};

const SCRAPE_FIXTURE = {
  success: true,
  data: {
    markdown:
      '# Cellino Law\n\nWe fight for injured people across Northern California. Cellino Law is a Sacramento personal injury firm that represents people hurt in car accidents and truck accidents, and families dealing with a wrongful death. ' +
      'Our offices serve Sacramento and Fresno. Call (916) 555-0123 or email info@cellinolaw.com for a free consultation about your case, and we will explain every option available to you.',
    rawHtml: HOME_HTML,
    links: ['https://www.facebook.com/cellinolaw', 'https://www.linkedin.com/company/cellino'],
    screenshot: 'https://storage.googleapis.com/screenshots/cellino.png',
    json: {
      business_name: 'Cellino Law',
      business_summary: 'Cellino Law is a Sacramento personal injury firm that represents people hurt in car accidents.',
      primary_services: ['Car Accident Law', 'Truck Accident Law'],
      secondary_services: ['Wrongful Death'],
      locations_cities: ['Sacramento', 'Fresno'],
      phone: '(916) 555-0123',
      email: 'info@cellinolaw.com',
    },
    metadata: {
      title: 'Cellino Law | Personal Injury Attorneys in Sacramento, CA',
      ogSiteName: 'Cellino Law',
      ogImage: 'https://www.cellinolaw.com/og.png',
      sourceURL: 'https://www.cellinolaw.com',
      statusCode: 200,
    },
  },
};

async function runProvider(url = 'https://www.cellinolaw.com') {
  return new FirecrawlProvider().run(url);
}

async function failureOf(responder: Responder): Promise<ScanError | undefined> {
  stubFetch(responder);
  try {
    await runProvider();
  } catch (e) {
    return e instanceof ScanError ? e : undefined;
  }
  return undefined;
}

const JSON_PROMPT_START = 'Extract structured business information';

async function main() {
  // =========================================================
  console.log('--- request bodies are v2 ---');
  {
    const map = buildMapBody('https://www.cellinolaw.com');
    assert(map.url === 'https://www.cellinolaw.com' && map.limit === 50 && map.timeout === 8000, 'map body: url, limit 50, 8 s server-side timeout');
    const home = buildHomepageScrapeBody('https://x.com', { type: 'json', prompt: 'p', schema: { type: 'object' } });
    const formats = home.formats as unknown[];
    assert(formats.includes('markdown') && formats.includes('rawHtml') && formats.includes('screenshot') && formats.includes('links'), 'homepage formats: markdown, rawHtml, links, screenshot');
    const jsonFmt = formats.find((f) => typeof f === 'object') as Record<string, unknown>;
    assert(jsonFmt?.type === 'json' && jsonFmt.prompt === 'p' && !!jsonFmt.schema, 'extraction is a { type: "json", prompt, schema } format object');
    assert(home.onlyMainContent === false && home.timeoutBehavior === 'return-partial' && home.timeout === 45000, 'homepage: full page, partial result on a slow JSON step, 45 s server-side');
    assert(!('extract' in home) && !('jsonOptions' in home), 'no v1 extract / jsonOptions keys');
    const page = buildPageScrapeBody('https://x.com/about');
    assert(JSON.stringify(page.formats) === '["markdown"]' && page.onlyMainContent === true && page.timeout === 12000, 'priority-page body: markdown only, 12 s server-side');
  }

  console.log('--- map links: v2 objects, v1 strings ---');
  {
    const urls = parseMapLinks(MAP_FIXTURE.links);
    assert(urls.length === 5 && urls[0] === 'https://www.cellinolaw.com/', 'object links read via .url');
    assert(parseMapLinks(['https://a.com/x']).join() === 'https://a.com/x', 'string links still read');
    assert(parseMapLinks(undefined).length === 0 && parseMapLinks([null, 5, {}]).length === 0, 'garbage links ignored');
  }

  // =========================================================
  console.log('--- happy path: one map + one homepage scrape, parsed from v2 shapes ---');
  {
    const calls = stubFetch((url) =>
      url.endsWith('/v2/map') ? { status: 200, body: MAP_FIXTURE } : { status: 200, body: SCRAPE_FIXTURE },
    );
    const result = await runProvider();
    assert(calls.length === 2, `exactly 2 Firecrawl calls when the JSON pass finds services and locations (got ${calls.length})`);
    assert(calls.every((c) => c.url.startsWith('https://api.firecrawl.dev/v2/')), 'every URL is /v2/');
    assert(!calls.some((c) => /\/v1\/|\/extract/.test(c.url)), 'no /v1/ and no /extract call');
    assert(calls.every((c) => c.auth === 'Bearer fc-test-key-not-real'), 'bearer auth sent');
    const scrape = calls.find((c) => c.url.endsWith('/v2/scrape'))!;
    const fmts = scrape.body.formats as unknown[];
    const jsonFmt = fmts.find((f) => typeof f === 'object') as { type: string; prompt: string; schema: { required: string[]; properties: Record<string, unknown> } };
    assert(jsonFmt.prompt.startsWith(JSON_PROMPT_START), 'the existing extraction prompt is unchanged');
    assert(jsonFmt.schema.required[0] === 'business_name' && 'primary_services' in jsonFmt.schema.properties, 'the existing extraction schema is unchanged');
    assert(result.branding?.screenshot_url === 'https://storage.googleapis.com/screenshots/cellino.png', 'screenshot URL read');
    assert(result.insights?.brand_name === 'Cellino Law', `brand name (got ${result.insights?.brand_name})`);
    assert((result.insights?.primary_services ?? []).map((s) => s.name).join() === 'Car Accident Law,Truck Accident Law', 'primary services read from data.json');
    assert((result.insights?.secondary_services ?? []).length === 1, 'secondary services read');
    assert((result.insights?.primary_locations ?? []).length >= 1, 'locations read');
    assert(result.insights?.contact_public?.phone === '(916) 555-0123', `phone (got ${result.insights?.contact_public?.phone})`);
    assert((result.insights?.social_links ?? []).map((s) => s.platform).join() === 'Facebook,LinkedIn', 'social links read from the links format');
    assert((result.insights?.key_pages ?? []).some((k) => k.reason === 'Homepage'), 'homepage key page from metadata.sourceURL');
    assert((result.branding?.colors ?? []).includes('#1a2b3c'), 'deterministic colour extraction still runs on rawHtml');
    assert(result.evidence.some((e) => e.excerpt.includes('json format')), 'evidence names the json format');
  }

  console.log('--- fallback: JSON pass empty -> priority pages chosen from object map links ---');
  {
    const bare = { ...SCRAPE_FIXTURE, data: { ...SCRAPE_FIXTURE.data, json: { business_name: 'Cellino Law' } } };
    const calls = stubFetch((url) =>
      url.endsWith('/v2/map') ? { status: 200, body: MAP_FIXTURE } : { status: 200, body: bare },
    );
    await runProvider();
    const pageCalls = calls.filter((c) => c.url.endsWith('/v2/scrape')).slice(1);
    assert(pageCalls.length > 0 && pageCalls.length <= 4, `1 to 4 priority-page scrapes (got ${pageCalls.length})`);
    assert(pageCalls.some((c) => String(c.body.url).includes('about-us')), 'about page picked from { url } map links');
    assert(pageCalls.every((c) => !String(c.body.url).includes('blog.other.com')), 'off-site map links skipped');
  }

  console.log('--- thin page (example.com): invented extraction is discarded ---');
  {
    const thin = {
      success: true,
      data: {
        markdown: '# Example Domain\n\nThis domain is for use in illustrative examples in documents.',
        rawHtml: '<html><head><title>Example Domain</title></head><body><h1>Example Domain</h1></body></html>',
        metadata: { title: 'Example Domain', sourceURL: 'https://example.com' },
        json: {
          business_name: 'ARCO Comfort Air',
          business_summary: 'ARCO Comfort Air provides HVAC services in Columbus.',
          primary_services: ['Consulting', 'Project Management'],
          secondary_services: ['Heating Repair'],
          locations_cities: ['Columbus', 'Seattle'],
          phone: '(555) 123-4567',
          email: 'hello@arco.example',
          address: '123 Main St, Columbus, OH 43215',
        },
      },
    };
    const calls = stubFetch((url) =>
      url.endsWith('/v2/map')
        ? { status: 200, body: { success: true, links: [{ url: 'http://127.0.0.1:80@example.com' }, { url: 'ftp://example.com/about' }, { url: 'https://example.com/about' }] } }
        : { status: 200, body: thin },
    );
    const result = await runProvider('https://example.com');
    const i = result.insights;
    assert(i?.brand_name === 'Example Domain', `brand is the page's own title, not the invented one (got ${i?.brand_name})`);
    assert((i?.primary_services ?? []).length === 0 && (i?.secondary_services ?? []).length === 0, 'invented services dropped');
    assert((i?.primary_locations ?? []).length === 0 && (i?.secondary_locations ?? []).length === 0, 'invented locations dropped');
    assert(!i?.contact_public?.phone && !i?.contact_public?.email && !i?.contact_public?.address, 'invented phone, email and address dropped');
    assert(!JSON.stringify(result).includes('ARCO') && !JSON.stringify(result).includes('555'), 'nothing invented anywhere in the result');
    const scraped = calls.filter((c) => c.url.endsWith('/v2/scrape')).map((c) => String(c.body.url));
    assert(scraped.every((u) => !u.includes('@') && !u.startsWith('ftp:')), 'priority pages never include userinfo or non-http map links');
  }

  console.log('--- the extraction prompt carries no real brand, phone or address ---');
  {
    const calls = stubFetch((url) => (url.endsWith('/v2/map') ? { status: 200, body: MAP_FIXTURE } : { status: 200, body: SCRAPE_FIXTURE }));
    await runProvider();
    const scrape = calls.find((c) => c.url.endsWith('/v2/scrape'))!;
    const jsonFmt = (scrape.body.formats as unknown[]).find((f) => typeof f === 'object') as { prompt: string };
    assert(!/BelRed|ARCO|Good Guys/i.test(jsonFmt.prompt), 'no real client names in the prompt examples');
  }

  console.log('--- a map failure alone does not fail the scan ---');
  {
    stubFetch((url) =>
      url.endsWith('/v2/map')
        ? { status: 402, body: { success: false, error: 'Payment Required: Insufficient credits' } }
        : { status: 200, body: SCRAPE_FIXTURE },
    );
    const result = await runProvider();
    assert((result.insights?.primary_services ?? []).length === 2, 'homepage result still returned');
  }

  console.log('--- v2 metadata shapes: title as an array ---');
  {
    const arr = { ...SCRAPE_FIXTURE, data: { ...SCRAPE_FIXTURE.data, metadata: { ...SCRAPE_FIXTURE.data.metadata, title: ['Cellino Law | Injury Attorneys', 'ignored'] } } };
    stubFetch((url) => (url.endsWith('/v2/map') ? { status: 200, body: MAP_FIXTURE } : { status: 200, body: arr }));
    const result = await runProvider();
    assert(result.insights?.brand_name === 'Cellino Law', 'array title does not break the scan');
  }

  // =========================================================
  console.log('--- every outbound call is time-limited ---');
  {
    const calls = stubFetch((url) => (url.endsWith('/v2/map') ? { status: 200, body: MAP_FIXTURE } : { status: 200, body: SCRAPE_FIXTURE }));
    await runProvider();
    assert(calls.length > 0 && calls.every((c) => c.signal instanceof AbortSignal), 'every fetch carries an AbortSignal');
    const ms = FIRECRAWL_LIMITS;
    assert(ms.mapMs <= 10_000 && ms.homepageMs <= 50_000 && ms.pageMs <= 15_000 && ms.totalMs <= 70_000, 'limits: map 10 s, homepage 50 s, page 15 s, total 70 s');
    assert(ms.homepageMs + ms.pageMs + DNS_CHECK_TIMEOUT_MS < 90_000, 'homepage + page round + DNS check fit the 90 s client window with room to spare');
  }

  // =========================================================
  console.log('--- the 2026-12 outage: Firecrawl answers 410 to the retired v1 endpoints ---');
  {
    const removed = (what: string) => ({
      status: 410,
      body: { success: false, code: 'ENDPOINT_REMOVED', error: `${what} is deprecated. Use /v2 instead.` },
    });
    const e = await failureOf(() => removed('/v1/scrape'));
    assert(e?.cls === 'scanner_unavailable', `410 ENDPOINT_REMOVED -> scanner_unavailable (got ${e?.cls})`);
    assert(!!e && e.staffDetail.includes('410') && e.staffDetail.includes('ENDPOINT_REMOVED'), 'staff detail keeps status and code');
    assert(!!e && !/410|firecrawl|ENDPOINT|v1|v2|key/i.test(e.message), 'client message names no status, vendor, endpoint or key');
    assert(e?.message === "Our website scanner isn't available right now. You can continue manually and fill these in yourself.", 'client message is the scanner-unavailable line');
  }

  console.log('--- classification by status ---');
  {
    const cases: [number, unknown, string][] = [
      [401, { success: false, error: 'Unauthorized: Invalid token' }, 'scanner_account'],
      [402, { success: false, error: 'Payment Required: Insufficient credits' }, 'scanner_account'],
      [403, { success: false, error: 'Forbidden' }, 'scanner_account'],
      [429, { success: false, error: 'Rate limit exceeded' }, 'scanner_account'],
      [404, { success: false, error: 'Not Found' }, 'scanner_unavailable'],
      [500, { success: false, error: 'Internal Server Error' }, 'scanner_unavailable'],
      [502, 'Bad Gateway', 'scanner_unavailable'],
      [503, { success: false, error: 'Service Unavailable' }, 'scanner_unavailable'],
      [408, { success: false, code: 'SCRAPE_TIMEOUT', error: 'Request Timeout' }, 'timeout'],
      [504, 'Gateway Timeout', 'timeout'],
      [500, { success: false, error: 'net::ERR_NAME_NOT_RESOLVED at https://nope.example' }, 'site_unreachable'],
      [500, { success: false, error: 'Specified URL is failing to load in the browser' }, 'site_unreachable'],
      [403, { success: false, error: 'We apologize for the inconvenience but we do not support this site', code: 'UNSUPPORTED_SITE' }, 'no_content'],
      [400, { success: false, error: 'Invalid URL' }, 'invalid_address'],
    ];
    for (const [status, body, want] of cases) {
      const e = await failureOf(() => ({ status, body }));
      assert(e?.cls === want, `HTTP ${status} ${typeof body === 'string' ? body : (body as { error: string }).error} -> ${want} (got ${e?.cls})`);
    }
  }

  console.log('--- network and timeout failures ---');
  {
    const down = await failureOf(() => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }));
    assert(down?.cls === 'scanner_unavailable', 'no route to api.firecrawl.dev -> scanner_unavailable');
    const slow = await failureOf(() => new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    assert(slow?.cls === 'timeout', 'our own time limit firing -> timeout');
    assert(!!slow && /took too long/.test(slow.message) && /continue manually/.test(slow.message), 'timeout message says it took too long and offers manual');
  }

  console.log('--- a 200 with success:false is classified by its own error text ---');
  {
    const unknown = await failureOf(() => ({ status: 200, body: { success: false, error: 'something' } }));
    assert(unknown?.cls === 'scanner_unavailable', 'unrecognised success:false text -> scanner_unavailable');
    assert(!!unknown && unknown.staffDetail.includes('something'), 'staff detail keeps the body error text');
    const causes: [unknown, string][] = [
      [{ success: false, code: 'SCRAPE_DNS_RESOLUTION_ERROR', error: 'DNS resolution error for nope-d1401.com. Please check the domain.' }, 'site_unreachable'],
      [{ success: false, error: 'Specified URL is failing to load in the browser. Error code: ERR_NAME_NOT_RESOLVED' }, 'site_unreachable'],
      [{ success: false, error: 'Specified URL is failing to load in the browser. Error code: ERR_CONNECTION_REFUSED' }, 'site_unreachable'],
      [{ success: false, error: 'Specified URL is failing to load in the browser. Error code: ERR_CERT_DATE_INVALID' }, 'site_unreachable'],
      [{ success: false, code: 'SCRAPE_SSL_ERROR', error: 'An SSL error occurred' }, 'site_unreachable'],
      [{ success: false, code: 'SCRAPE_TIMEOUT', error: 'Scrape timed out' }, 'timeout'],
    ];
    for (const [body, want] of causes) {
      const e = await failureOf(() => ({ status: 200, body }));
      assert(e?.cls === want, `200 ${JSON.stringify(body)} -> ${want} (got ${e?.cls})`);
    }
    const dns = await failureOf(() => ({ status: 200, body: causes[0][0] }));
    assert(!!dns && /couldn't reach/.test(dns.message) && !/scanner/i.test(dns.message), 'a DNS failure never blames our scanner');
  }

  // =========================================================
  console.log('--- messages per class ---');
  {
    assert(clientMessageFor('scanner_account') === clientMessageFor('scanner_unavailable'), 'account problems read like "unavailable" to the client');
    assert(clientMessageFor('site_unreachable', 'cellinolaw.com') === "We couldn't reach cellinolaw.com. Check the address, or continue manually.", 'unreachable names the host');
    assert(/couldn't extract usable information/.test(clientMessageFor('no_content')) && /continue manually/.test(clientMessageFor('no_content')), 'no-content keeps today\'s wording, with manual');
    assert(/Check it and try again, or continue manually/.test(clientMessageFor('invalid_address')), 'invalid address message');
    const all = (['scanner_unavailable', 'scanner_account', 'site_unreachable', 'no_content', 'timeout', 'invalid_address'] as const).map((c) => clientMessageFor(c, 'example.com'));
    assert(all.every((m) => /continue manually/i.test(m)), 'every class offers "continue manually"');
    assert(all.every((m) => !/firecrawl|http|40\d|50\d|api key|credit|ENDPOINT/i.test(m)), 'no message carries internals');
    assert(/continue manually/i.test(SCAN_CONNECTION_MESSAGE), 'connection-lost message offers manual too');
  }

  console.log('--- what a failed record stores ---');
  {
    const e = classifyFirecrawlHttp('POST /v2/scrape', 402, JSON.stringify({ success: false, error: 'Payment Required: Insufficient credits' }), 'cellinolaw.com');
    const rec = failureRecordFields(e, 'https://www.cellinolaw.com', 'cellinolaw.com');
    assert(rec.error === clientMessageFor('scanner_account'), 'record.error = the client-safe message');
    assert(rec.evidence.length === 1 && rec.evidence[0].excerpt.includes('402') && rec.evidence[0].excerpt.includes('Insufficient credits'), 'evidence keeps the precise status and body for staff');
    assert(!rec.error.includes('402'), 'status code not in the client-visible field');
    const unknown = failureRecordFields(new Error('Cannot read properties of undefined'), 'https://www.cellinolaw.com');
    assert(unknown.cls === 'scanner_unavailable' && !unknown.error.includes('Cannot read'), 'an unexpected exception never leaks its text to the client');
    assert(toScanError(e) === e, 'a ScanError passes through unchanged');
    assert(classifyFetchFailure('POST /v2/map', e) === e, 'classifyFetchFailure keeps a ScanError');
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => {
    globalThis.fetch = realFetch;
  });
