// Run: npx tsx src/lib/siteIntelligence/scan-quality.test.ts
//
// D14.01 scan quality. fetch is stubbed throughout; nothing touches the network
// or spends a credit. Sections:
//   1. key pages: assets and endpoints never listed or scraped, readable titles
//   2. invented brand colours are dropped, colours the page holds are kept
//   3. several office addresses pre-fill the existing address field
//   4. PageSpeed: retried once on a 5xx, and shown as unavailable when it fails
//   5. the admin analyze route rejects bad addresses like the client route

process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://supabase.test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test-key';
process.env.FIRECRAWL_API_KEY = 'fc-test-key-not-real';
delete process.env.WAPPALYZER_API_KEY;
delete process.env.BUILTWITH_API_KEY;
delete process.env.PAGESPEED_API_KEY;

import { promises as dns } from 'node:dns';
import { NextRequest } from 'next/server';
import { genericTitles, isRealPageUrl, keyPageTitle, realKeyPages, titleFromPath } from './key-pages';
import { isGroundedColor } from './grounding';
import { FirecrawlProvider } from './providers/firecrawl';
import { buildPrefillMap } from './field-mapping';
import { buildQuestionOverrides } from './question-overrides';
import { INVALID_ADDRESS_MESSAGE } from './normalise-url';
import { siteInsightsSchema, brandingSchema } from './schemas';

console.log('[[SUITE-CONTRACT]] sections=5');

function assert(cond: boolean, label: string) {
  origLog(`  ${cond ? 'PASS' : 'FAIL'}  ${label}`);
  if (!cond) process.exitCode = 1;
}

const realFetch = globalThis.fetch;
const realLookup = dns.lookup;
const origError = console.error;
const origWarn = console.warn;
const origLog = console.log;

type Responder = (url: string, body: Record<string, unknown>) => { status: number; body: unknown } | Error;
function stubFetch(responder: Responder): string[] {
  const urls: string[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (String((init?.headers as Record<string, string> | undefined)?.['user-agent'] ?? '').includes('ClixsyOnboardingScan')) return new Response('', { status: 404 });
    urls.push(url);
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(String(init?.body ?? '{}')); } catch { /* not JSON */ }
    const r = responder(url, body);
    if (r instanceof Error) throw r;
    return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body), { status: r.status, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  return urls;
}

const LONG_MD =
  '# Cellino Law\n\nWe fight for injured people across Northern California. Cellino Law is a Sacramento personal injury firm that represents people hurt in car accidents and truck accidents, and families dealing with a wrongful death. ' +
  'Our offices serve Sacramento and Fresno. Call (916) 555-0123 or email info@cellinolaw.com for a free consultation about your case, and we will explain every option available to you.';

function scrapeBody(opts: { markdown?: string; html?: string; json: Record<string, unknown> }) {
  return {
    success: true,
    data: {
      markdown: opts.markdown ?? LONG_MD,
      rawHtml: opts.html ?? '<html><head><title>Cellino Law</title></head><body><h1>Cellino Law</h1></body></html>',
      links: [],
      json: opts.json,
      metadata: { title: 'Cellino Law | Personal Injury Attorneys in Sacramento, CA', ogSiteName: 'Cellino Law', sourceURL: 'https://www.cellinolaw.com', statusCode: 200 },
    },
  };
}

async function main() {
  console.log = () => {};
  const out = (...a: unknown[]) => origLog(...a);
  console.warn = () => {};

  try {
    // =========================================================
    out('--- 1. key pages: only real pages, readable titles ---');
    {
      const junk = [
        'https://www.cellinolaw.com/styles.css', 'https://www.cellinolaw.com/sitemap.xml', 'https://www.cellinolaw.com/cdn-cgi/trace',
        'https://www.cellinolaw.com/s.js', 'https://www.cellinolaw.com/logo.png', 'https://www.cellinolaw.com/font.woff2',
        'https://www.cellinolaw.com/feed/', 'https://www.cellinolaw.com/wp-json/wp/v2/pages', 'https://www.cellinolaw.com/data.json',
        'https://www.cellinolaw.com/robots.txt', 'https://www.cellinolaw.com/brochure.pdf', 'https://www.cellinolaw.com/assets/app.9f3.js',
      ];
      assert(junk.every((u) => !isRealPageUrl(u)), 'css, js, xml, json, images, fonts, feeds, pdf, /cdn-cgi/ and similar are not pages');
      const real = ['https://www.cellinolaw.com/', 'https://www.cellinolaw.com/about-us/', 'https://www.cellinolaw.com/practice-areas/car-accidents', 'https://www.cellinolaw.com/feedback', 'https://www.cellinolaw.com/contact.html'];
      assert(real.every(isRealPageUrl), '"/feedback" and "/contact.html" are real pages (no prefix false positives)');
      assert(titleFromPath('https://x.com/practice-areas/car-accidents') === 'Car Accidents', 'title from the path: Car Accidents');
      assert(titleFromPath('https://x.com/contact.html') === 'Contact', 'title from the path drops the extension');
      assert(keyPageTitle('https://x.com/about-us/', 'About Our Firm | Cellino Law') === 'About Our Firm', "the page's own title wins, trimmed at the separator");
      assert(keyPageTitle('https://x.com/about-us/', undefined) === 'About Us', 'no own title: cleaned path name');
      const mw = 'https://www.855mikewins.com';
      assert(!isRealPageUrl(`${mw}/like-a-good-neighbor-what-to-do-about-it.md`), 'a .md URL (served as text/markdown) is not a page');
      assert(['markdown', 'rst', 'yml', 'yaml', 'log', 'sql'].every((e) => !isRealPageUrl(`${mw}/x.${e}`)), 'text and markup file extensions are not pages');
      const generic = genericTitles('Michigan Personal Injury Attorney | 855-Mike-Wins', [
        'Michigan Personal Injury Attorney', 'Michigan Personal Injury Attorney', 'www.855mikewins.com', '855mikewins.com', 'Kelly Casper Vogiatzis | 855-Mike-Wins',
      ]);
      assert(keyPageTitle(`${mw}/meet-your-team/kevin-roberts`, '855mikewins.com', generic) === 'Kevin Roberts', 'a hostname-only title falls back to the path name');
      assert(keyPageTitle(`${mw}/x`, 'www.855mikewins.com', generic) === 'X', 'a www hostname title falls back to the path name');
      assert(keyPageTitle(`${mw}/meet-your-team/kelly-vogiatzis`, 'Michigan Personal Injury Attorney', generic) === 'Kelly Vogiatzis', "the site's generic title falls back to the path name");
      assert(keyPageTitle(`${mw}/meet-your-team/kelly-vogiatzis`, 'Kelly Casper Vogiatzis | 855-Mike-Wins', generic) === 'Kelly Casper Vogiatzis', "a page's own distinct title is kept");
      assert(keyPageTitle(`${mw}/`, 'Michigan Personal Injury Attorney', generic) === 'Michigan Personal Injury Attorney', 'the homepage keeps its own title');
      const cleaned = realKeyPages([
        { url: 'https://x.com/styles.css', title: 'Styles.Css' }, { url: 'https://x.com/about', title: 'About' },
        { url: 'https://x.com/about/', title: 'About again' }, { url: 'https://x.com/cdn-cgi/trace', title: 'Trace' },
        { url: 'https://x.com/s.js', title: 'S.Js' }, { url: 'https://x.com/sitemap.xml', title: 'Sitemap.Xml' },
      ]);
      assert(cleaned.length === 1 && cleaned[0].title === 'About', 'a stored list with Styles.Css, Sitemap.Xml, Trace and S.Js is cleaned to the one real page');
      assert(realKeyPages(undefined).length === 0, 'a missing list is empty');

      const map = {
        success: true,
        links: [
          { url: 'https://www.cellinolaw.com/', title: 'Home' },
          { url: 'https://www.cellinolaw.com/styles.css' }, { url: 'https://www.cellinolaw.com/sitemap.xml' },
          { url: 'https://www.cellinolaw.com/cdn-cgi/trace' }, { url: 'https://www.cellinolaw.com/s.js' },
          { url: 'https://www.cellinolaw.com/about-us/', title: 'About Our Firm | Cellino Law' },
          { url: 'https://www.cellinolaw.com/practice-areas/car-accidents' },
          { url: 'https://www.cellinolaw.com/contact/' },
        ],
      };
      const urls = stubFetch((u) => (u.endsWith('/v2/map') ? { status: 200, body: map } : { status: 200, body: scrapeBody({ json: { business_name: 'Cellino Law' } }) }));
      const result = await new FirecrawlProvider().run('https://www.cellinolaw.com');
      const titles = (result.insights?.key_pages ?? []).map((k) => k.title);
      const listed = (result.insights?.key_pages ?? []).map((k) => k.url);
      assert(listed.every(isRealPageUrl), `no junk in the key pages (got ${listed.join(' ')})`);
      assert(titles.includes('About Our Firm') && titles.includes('Car Accidents') && titles.includes('Contact'), `readable titles (got ${titles.join(' | ')})`);
      assert(titles.every((t) => !/\.(css|js|xml)$/i.test(t) && t !== 'Trace'), 'no Styles.Css, Sitemap.Xml, Trace or S.Js');
      assert(urls.filter((u) => u.endsWith('/v2/scrape')).length >= 2, 'priority pages were scraped');
    }
    {
      const scraped: string[] = [];
      stubFetch((u, b) => {
        if (u.endsWith('/v2/map')) return { status: 200, body: { success: true, links: [
          'https://example.com/', 'http://example.com', 'https://example.com/about', 'https://example.com/about/', 'http://www.example.com/about',
          'https://www.example.com/contact',
        ] } };
        scraped.push(String(b.url));
        return { status: 200, body: scrapeBody({ json: { business_name: 'Example' } }) };
      });
      const apex = await new FirecrawlProvider().run('https://example.com');
      const keys = (apex.insights?.key_pages ?? []).map((k) => k.url.replace(/^https?:\/\/(www\.)?/, '').replace(/\/+$/, ''));
      assert(new Set(keys).size === keys.length, `each page is listed once (got ${keys.join(' ')})`);
      const scrapedKeys = scraped.map((u) => u.replace(/^https?:\/\/(www\.)?/, '').replace(/\/+$/, ''));
      assert(scrapedKeys.filter((k) => k === 'example.com/about').length === 1, 'scheme, slash and www variants of one URL are scraped once');
      assert(scrapedKeys.includes('example.com/contact'), 'a www link is not skipped when the scan started on the apex domain');
    }
    {
      const scraped: string[] = [];
      stubFetch((u, b) => {
        if (u.endsWith('/v2/map')) return { status: 200, body: { success: true, links: ['https://a.com/', 'https://a.com/styles.css', 'https://a.com/cdn-cgi/trace', 'https://a.com/s.js', 'https://a.com/about'] } };
        scraped.push(String(b.url));
        return { status: 200, body: scrapeBody({ json: { business_name: 'A' } }) };
      });
      await new FirecrawlProvider().run('https://a.com');
      assert(scraped.every((s) => isRealPageUrl(s)), `assets and endpoints are never scraped as priority pages (scraped ${scraped.join(' ')})`);
    }

    // =========================================================
    out('--- 2. invented brand colours are dropped ---');
    {
      assert(isGroundedColor('#1A2B3C', '<meta name="theme-color" content="#1a2b3c">'), 'hex found in the HTML, any case');
      assert(isGroundedColor('#fff', 'a{color:#ffffff}'), 'short hex matches its long form on the page');
      assert(isGroundedColor('#336699', 'a{color:#369}'), 'long hex matches its short form on the page');
      assert(isGroundedColor('#FF5733', 'a{color:rgb(255, 87, 51)}'), 'an rgb() the page writes counts');
      assert(!isGroundedColor('#FF5733', 'a{color:#ff573}'), 'a longer hex that merely starts the same does not count');
      assert(!isGroundedColor('red', '<p>red</p>'), 'a colour name is not a hex code');

      stubFetch((u) => (u.endsWith('/v2/map')
        ? { status: 200, body: { success: true, links: [] } }
        : { status: 200, body: scrapeBody({
            markdown: '# Example Domain\n\nThis domain is for use in illustrative examples in documents.',
            html: '<html><head><title>Example Domain</title></head><body><h1>Example Domain</h1></body></html>',
            json: { business_name: 'Example Domain', brand_colors: ['#FF5733', '#33FF57', '#3357FF'], fonts: [] },
          }) }));
      const thin = await new FirecrawlProvider().run('https://example.com');
      const thinColors = thin.branding?.colors ?? [];
      assert(thinColors.length === 0, `example.com keeps no invented colours (got ${thinColors.join(',') || 'none'})`);

      stubFetch((u) => (u.endsWith('/v2/map')
        ? { status: 200, body: { success: true, links: [] } }
        : { status: 200, body: scrapeBody({
            html: '<html><head><title>Cellino Law</title><style>.btn{background:#a1b2c3}</style></head><body><h1>Cellino Law</h1></body></html>',
            json: { business_name: 'Cellino Law', primary_services: ['Car Accident Law'], locations_cities: ['Sacramento'], brand_colors: ['#A1B2C3', '#FF5733'] },
          }) }));
      const rich = await new FirecrawlProvider().run('https://www.cellinolaw.com');
      const richColors = (rich.branding?.colors ?? []).map((c) => c.toLowerCase());
      assert(richColors.includes('#a1b2c3') && !richColors.includes('#ff5733'), `a colour in the page CSS is kept, an invented one dropped (got ${richColors.join(',')})`);
    }

    // =========================================================
    out('--- 3. several office addresses pre-fill the address field ---');
    {
      const offices = [
        '3 Park Ave, New York, NY 10016', '1 Main Street, Buffalo, NY 14203', '200 Elm Road, Albany, NY 12207',
        '45 Lake Drive, Rochester, NY 14604',
      ];
      const html = `<html><head><title>Cellino Law</title></head><body>${offices.map((o) => `<address>${o}</address>`).join('')}</body></html>`;
      stubFetch((u) => (u.endsWith('/v2/map')
        ? { status: 200, body: { success: true, links: [] } }
        : { status: 200, body: scrapeBody({
            html,
            json: {
              business_name: 'Cellino Law', primary_services: ['Car Accident Law'], locations_cities: ['Sacramento'],
              address: offices[1],
              office_addresses: [...offices, '99 Invented Blvd, Nowhere, ZZ 00000', offices[0], 'x'],
            },
          }) }));
      const r = await new FirecrawlProvider().run('https://www.cellinolaw.com');
      const found = r.insights?.contact_public?.addresses ?? [];
      assert(found.length === 4, `4 grounded, de-duplicated addresses (got ${found.length})`);
      assert(found[0] === offices[1], 'the main address leads the list');
      assert(!found.some((a) => a.includes('Invented')), 'an address the page does not contain is dropped');

      const insights = siteInsightsSchema.parse(r.insights);
      const prefill = buildPrefillMap(insights, { analytics: [], frameworks: [], other: [] }, brandingSchema.parse({}));
      const entry = prefill['physical_address'];
      assert(!!entry && String(entry.suggested_value).split('\n').length === 4 && String(entry.suggested_value).startsWith(offices[1]), 'physical_address is pre-filled with all 4, one per line, main first');
      assert(entry.policy === 'autofill', 'it follows the existing confidence policy (autofill)');
      const overrides = buildQuestionOverrides(insights, undefined, { analytics: [], frameworks: [], other: [] });
      assert(String(overrides['physical_address']?.label_override).includes('4 office addresses'), 'the confirmation card says it found 4 addresses');
      assert(Object.keys(prefill).every((k) => !/office_addresses|addresses$/.test(k)), 'no new answer field is created');

      stubFetch((u) => (u.endsWith('/v2/map')
        ? { status: 200, body: { success: true, links: [] } }
        : { status: 200, body: scrapeBody({ html, json: { business_name: 'Cellino Law', primary_services: ['Car Accident Law'], address: offices[0] } }) }));
      const single = await new FirecrawlProvider().run('https://www.cellinolaw.com');
      const one = siteInsightsSchema.parse(single.insights);
      const oneEntry = buildPrefillMap(one, { analytics: [], frameworks: [], other: [] }, brandingSchema.parse({}))['physical_address'];
      assert(oneEntry?.suggested_value === offices[0] && !single.insights?.contact_public?.addresses, 'a single-address site behaves as before');

      stubFetch((u) => (u.endsWith('/v2/map')
        ? { status: 200, body: { success: true, links: [] } }
        : { status: 200, body: scrapeBody({ html, json: { business_name: 'Cellino Law', primary_services: ['Car Accident Law'], office_addresses: offices } }) }));
      const noMain = await new FirecrawlProvider().run('https://www.cellinolaw.com');
      assert((noMain.insights?.contact_public?.addresses ?? []).length === 4 && !noMain.insights?.contact_public?.address, 'office addresses survive when no single main address was extracted');
      const noMainInsights = siteInsightsSchema.parse(noMain.insights);
      const noMainEntry = buildPrefillMap(noMainInsights, { analytics: [], frameworks: [], other: [] }, brandingSchema.parse({}))['physical_address'];
      assert(String(noMainEntry?.suggested_value).split('\n').length === 4, 'physical_address is pre-filled with all 4 offices without a main address');
      const noMainOverrides = buildQuestionOverrides(noMainInsights, undefined, { analytics: [], frameworks: [], other: [] });
      assert(String(noMainOverrides['physical_address']?.label_override).includes('4 office addresses'), 'the confirmation card still appears without a main address');
    }

    // =========================================================
    out('--- 4. PageSpeed: one retry on a 5xx, "unavailable" when it fails ---');
    {
      process.env.PAGESPEED_API_KEY = 'ps-test-key';
      const { PageSpeedProvider } = await import('./providers/pagespeed');
      let calls = 0;
      stubFetch((u) => {
        calls++;
        if (!u.includes('pagespeedonline')) return { status: 404, body: {} };
        return calls === 1
          ? { status: 500, body: { error: 'backend' } }
          : { status: 200, body: { lighthouseResult: { categories: { performance: { score: 0.91 }, seo: { score: 0.8 } }, audits: {} } } };
      });
      const ok = await new PageSpeedProvider().run('https://www.cellinolaw.com');
      assert(calls === 2 && ok.metrics?.performance_score === 91, `a 500 is retried once and the second answer used (calls=${calls}, score=${ok.metrics?.performance_score})`);

      calls = 0;
      stubFetch(() => { calls++; return { status: 400, body: { error: 'bad url' } }; });
      let threw = '';
      try { await new PageSpeedProvider().run('https://www.cellinolaw.com'); } catch (e) { threw = String(e); }
      assert(calls === 1 && threw.includes('400'), 'a 400 is not retried and still raises');

      // The whole scan: PageSpeed down, the rest fine -> the record says so.
      dns.lookup = (async () => ({ address: '203.0.113.9', family: 4 })) as unknown as typeof dns.lookup;
      const saved: { completed: { status?: string; metrics?: { pagespeed_unavailable?: boolean; pagespeed_unavailable_reason?: string }; error?: string } | null } = { completed: null };
      globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        const j = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } });
        if (url.startsWith('http://supabase.test')) {
          if (init?.method === 'PATCH') {
            const b = JSON.parse(String(init.body));
            if (b.status === 'completed') saved.completed = b;
            return new Response(null, { status: 204 });
          }
          return j(200, { id: 'rec-1', website_url: 'https://www.cellinolaw.com', status: 'running' });
        }
        if (url.includes('pagespeedonline')) return j(500, { error: 'backend' });
        if (url.endsWith('/v2/map')) return j(200, { success: true, links: [] });
        return j(200, scrapeBody({ json: { business_name: 'Cellino Law', primary_services: ['Car Accident Law'], locations_cities: ['Sacramento'] } }));
      }) as typeof fetch;
      const { runSiteAnalysis } = await import('./analyze');
      console.error = () => {};
      await runSiteAnalysis('rec-1');
      const completed = saved.completed;
      assert(completed?.status === 'completed', 'the scan still completes without PageSpeed');
      assert(completed?.metrics?.pagespeed_unavailable === true, 'the record carries pagespeed_unavailable');
      assert(completed?.metrics?.pagespeed_unavailable_reason === 'api_error', 'the record carries the real cause (a Google HTTP 500 is an api_error)');
      assert(String(completed?.error).includes('pagespeed'), 'the failure is still logged on the record');
      delete process.env.PAGESPEED_API_KEY;
    }

    // =========================================================
    out('--- 5. the admin analyze route checks the address like the client route ---');
    {
      const admin = (await import('../../app/api/admin/site-intelligence/analyze/route')).POST;
      const pub = (await import('../../app/api/public/site-intelligence/analyze/route')).POST;
      const call = (post: (r: NextRequest) => Promise<Response>, body: unknown) =>
        post(new NextRequest('http://localhost/api/x', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
      for (const bad of ['N/A', 'tbd', 'not a url', 'ftp://example.com', 'localhost', 'a..com']) {
        const a = await call(admin, { websiteUrl: bad });
        const abody = await a.json() as { error: string };
        const p = await call(pub, { token: 'tok', websiteUrl: bad });
        const pbody = await p.json() as { error: string };
        assert(a.status === 400 && abody.error === INVALID_ADDRESS_MESSAGE, `admin: "${bad}" -> 400 with the shared message`);
        assert(p.status === 400 && pbody.error === abody.error, `client route answers "${bad}" identically`);
      }
      const missing = await call(admin, { websiteUrl: '' });
      assert(missing.status === 400 && ((await missing.json()) as { error: string }).error === 'websiteUrl is required', 'an empty address is "websiteUrl is required"');
      const nonString = await call(admin, { websiteUrl: 42 });
      assert(nonString.status === 400, 'a non-string address is 400');
    }
  } finally {
    console.log = origLog;
    console.error = origError;
    console.warn = origWarn;
    globalThis.fetch = realFetch;
    dns.lookup = realLookup;
  }
  console.log('[[SUITE-END]] sections=5');
  process.exit(process.exitCode ?? 0);
}

main().catch((e) => { console.log = origLog; console.error(e); process.exit(1); });
