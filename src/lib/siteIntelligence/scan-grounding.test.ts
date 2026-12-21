// Run: npx tsx src/lib/siteIntelligence/scan-grounding.test.ts
//
// D14.09 and D14.10. A scan value is shown or pre-filled only when the site's own
// page backs it, and the business name is the site's own name, never a page title.
// fetch is stubbed; nothing touches the network or spends a credit. The HTML in
// fixtures/ is trimmed from the real homepages (head metadata, JSON-LD, logo
// images, footer copyright line). Sections:
//   1. thin page (example.com): no summary, platform or location is invented
//   2. platform: from the page source only
//   3. summary: kept only when the page's own words back it
//   4. locations: kept only when the page's visible text writes them
//   5. business name: every source in order, generic titles refused
//   6. the named sites from their real HTML, end to end through the provider

process.env.FIRECRAWL_API_KEY = 'fc-test-key-not-real';

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { FirecrawlProvider } from './providers/firecrawl';
import { detectPlatform, extractStreetAddresses, isGroundedLocation, pageHasBodyBeyond, isGroundedSummary, visibleHtmlText, visibleMarkdownText } from './grounding';
import { extractJsonLdName, extractSiteNames, isGenericName, sanitiseBrandName } from './brand-name-sanitiser';
import { passesSummaryHygiene } from './extraction-sanitisers';
import { buildPrefillMap } from './field-mapping';
import { buildQuestionOverrides } from './question-overrides';

console.log('[[SUITE-CONTRACT]] sections=6');

const origLog = console.log;
function assert(cond: boolean, label: string) {
  origLog(`  ${cond ? 'PASS' : 'FAIL'}  ${label}`);
  if (!cond) process.exitCode = 1;
}

const fixture = (site: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${site}.html`, import.meta.url)), 'utf8');

const realFetch = globalThis.fetch;
function stubFetch(scrapeData: Record<string, unknown>, pageMarkdown?: string) {
  let first = true;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.endsWith('/v2/map')) return new Response(JSON.stringify({ success: true, links: [] }), { status: 200 });
    if (first) {
      first = false;
      return new Response(JSON.stringify({ success: true, data: scrapeData }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: true, data: { markdown: pageMarkdown ?? '' } }), { status: 200 });
  }) as typeof fetch;
}

async function scan(url: string, scrapeData: Record<string, unknown>) {
  stubFetch(scrapeData);
  const result = await new FirecrawlProvider().run(url);
  const insights = {
    brand_name: result.insights?.brand_name,
    business_summary: result.insights?.business_summary,
    primary_services: result.insights?.primary_services ?? [],
    secondary_services: result.insights?.secondary_services ?? [],
    primary_locations: result.insights?.primary_locations ?? [],
    secondary_locations: result.insights?.secondary_locations ?? [],
    contact_public: result.insights?.contact_public,
    social_links: [],
    focus_themes: [],
    key_pages: result.insights?.key_pages ?? [],
  };
  const techStack = result.tech_stack ? { analytics: [], frameworks: [], other: [], ...result.tech_stack } : null;
  const prefill = buildPrefillMap(insights, techStack, { colors: [], fonts: [], ...result.branding });
  const overrides = buildQuestionOverrides(insights, techStack?.cms, techStack);
  return { result, insights, prefill, overrides };
}

const LONG_PROSE =
  'We fight for injured people across Northern California. Our firm represents people hurt in car accidents and truck accidents, and families dealing with a wrongful death. ' +
  'Our offices serve Sacramento and Fresno. Call us for a free consultation about your case, and we will explain every option available to you.';

async function main() {
  console.log = () => {};
  const out = (...a: unknown[]) => origLog(...a);
  console.warn = () => {};
  try {
    // =========================================================
    out('--- 1. thin page (example.com): show less, invent nothing ---');
    {
      const html = '<html><head><title>Example Domain</title></head><body><div><h1>Example Domain</h1><p>This domain is for use in illustrative examples in documents. You may use this domain in literature without prior coordination or asking for permission.</p><p><a href="https://example.com/new-york/">More information...</a></p></div></body></html>';
      const markdown = '# Example Domain\n\nThis domain is for use in illustrative examples in documents. You may use this domain in literature without prior coordination or asking for permission.\n\n[More information...](https://example.com/new-york/)';
      const { result, insights, prefill, overrides } = await scan('https://EXAMPLE.COM/Some/Path', {
        markdown,
        rawHtml: html,
        metadata: { title: 'Example Domain', sourceURL: 'https://example.com/Some/Path' },
        json: {
          business_name: 'Example Company',
          business_summary: 'Example Company provides innovative solutions for business challenges, focusing on efficiency and productivity.',
          primary_services: ['Innovative Solutions'],
          locations_cities: ['New York'],
          cms_platform: 'WordPress',
        },
      });
      assert(insights.business_summary === undefined, `no summary (got ${JSON.stringify(insights.business_summary)})`);
      assert(!JSON.stringify(result).includes('local business'), 'no "... is a local business." line anywhere');
      assert(result.tech_stack === undefined, `no platform (got ${JSON.stringify(result.tech_stack)})`);
      assert(insights.primary_locations.length === 0 && insights.secondary_locations.length === 0, 'no location');
      assert(!('main_geographical_areas' in prefill) && !('website_platform' in prefill), 'no area or platform pre-fill');
      assert(!('main_geographical_areas' in overrides) && !('website_platform' in overrides), 'no area or platform confirmation card');
      assert(insights.primary_services.length === 0 && insights.secondary_services.length === 0, 'no services');
      assert(!insights.contact_public, 'no phone, email or address');
      assert(insights.brand_name === 'Example Domain', `the name is the page's own title (got ${insights.brand_name})`);
    }

    {
      const sentence = 'This domain is for use in documentation examples without needing permission. This is not a service; avoid relying on it for testing and monitoring purposes.';
      const markdown = `${sentence}\n\n[Learn more](https://www.iana.org/domains/example/with/a/long/path/that/pads/the/markdown/past/three/hundred/characters/so/only/the/visible/text/is/short/enough/to/matter)`;
      assert(markdown.length >= 300, `the markdown is over 300 characters (${markdown.length}) because of the link target`);
      const { insights } = await scan('https://example.com', {
        markdown,
        rawHtml: `<html><head><title>Example Domain</title></head><body><p>${sentence}</p></body></html>`,
        metadata: { title: 'Example Domain', sourceURL: 'https://example.com' },
        json: { business_name: 'Example Domain', business_summary: sentence },
      });
      assert(insights.business_summary === undefined, `the page's own one-sentence text is not offered as a summary (got ${JSON.stringify(insights.business_summary)})`);
      const body = `${sentence} ${'x'.repeat(342 - sentence.length - 1)}`;
      assert(!pageHasBodyBeyond(sentence, body), 'a 342-character page whose text is mostly the summary has no body beyond it');
      assert(pageHasBodyBeyond('We fix pipes.', 'word '.repeat(200)), 'a page with a real body backs a short summary');
    }

    {
      const en = 'This domain is for use in documentation examples without needing permission. This is not a service; avoid relying on it for testing and monitoring purposes.';
      const translations = [
        'هذا النطاق مُخصص للاستخدام في أمثلة التوثيق دون الحاجة إلى إذن. هذه ليست خدمة، يُرجى تجنب الاعتماد عليها لأغراض الاختبار والمراقبة.',
        '该域名仅用于文档示例，无需获得许可。这并非一项服务，请勿将其用于测试和监控目的。',
        'L’usage de ce domaine est réservé à des exemples de documentation, sans autorisation préalable.  Il ne s’agit pas d’un service ; son utilisation à des fins de test ou de surveillance est à éviter.',
        'Данный домен предназначен для использования в примерах документации без необходимости получения предварительного разрешения. Это не сервис; не рекомендуется его использование для тестирования и мониторинга.',
        'Este dominio está destinado al uso en ejemplos de documentación sin necesidad de permiso. Esto no es un servicio; evitar utilizarlo para realizar pruebas o monitoreos.',
      ];
      const markdown = [en, ...translations, '[Learn more](https://iana.org/help/example-domains)'].join('\n\n');
      assert(visibleMarkdownText(markdown).length > 700, 'the rendered page is long once the script adds its translations');
      assert(!pageHasBodyBeyond(en, visibleMarkdownText(markdown)), 'translations of the one notice are not a body beyond it');
      const { insights, result, prefill } = await scan('https://example.com', {
        markdown,
        rawHtml: `<html><head><title>Example Domain</title></head><body><p>${en}</p>${translations.map((t) => `<p>${t}</p>`).join('')}</body></html>`,
        metadata: { title: 'Example Domain', sourceURL: 'https://example.com' },
        json: { business_name: 'Example Domain', business_summary: en, fonts: ['Arial', 'Helvetica'] },
      });
      assert(insights.business_summary === undefined, `the translated one-notice page has no summary (got ${JSON.stringify(insights.business_summary)})`);
      assert(!('typography_fonts' in prefill), 'a font the page never names is not pre-filled');
      assert(result.tech_stack === undefined && !insights.contact_public, 'nothing else is kept either');
      assert(pageHasBodyBeyond('We fix pipes.', 'Nous réparons les tuyaux. '.repeat(20) + LONG_PROSE), 'a real English body still counts when a French copy sits beside it');
    }

    // =========================================================
    out('--- 2. platform: only from the page source ---');
    {
      assert(detectPlatform(fixture('christensenhymas.com')) === 'WordPress', 'christensenhymas.com: generator meta tag says WordPress');
      assert(detectPlatform(fixture('jimadler.com')) === 'WordPress', 'jimadler.com: wp-content asset paths');
      assert(detectPlatform('<meta name="generator" content="Wix.com Website Builder">') === 'Wix', 'Wix generator tag');
      assert(detectPlatform('<img src="https://cdn.shopify.com/s/files/1/logo.png">') === 'Shopify', 'Shopify CDN');
      assert(detectPlatform('<img src="https://static1.squarespace.com/static/a.jpg">') === 'Squarespace', 'Squarespace CDN');
      assert(detectPlatform('<link href="https://assets.website-files.com/x.css">') === 'Webflow', 'Webflow assets');
      assert(detectPlatform('<html><body><h1>Example Domain</h1></body></html>') === undefined, 'a plain page has no platform');
      assert(detectPlatform('<p>We build WordPress sites and Shopify stores.</p>') === undefined, 'the word "WordPress" in prose is not evidence');
      assert(detectPlatform('<meta name="generator" content="Elementor 4.3.5">') === undefined, 'a page builder alone is not a platform');
      const withEvidence = await scan('https://christensenhymas.com', {
        markdown: LONG_PROSE,
        rawHtml: fixture('christensenhymas.com'),
        metadata: { title: 'Utah Personal Injury Attorney', sourceURL: 'https://christensenhymas.com' },
        json: { business_name: 'Good Guys Injury Law', cms_platform: 'Shopify' },
      });
      assert(withEvidence.result.tech_stack?.cms === 'WordPress', `the page source wins over the model's guess (got ${withEvidence.result.tech_stack?.cms})`);
      assert(withEvidence.prefill.website_platform?.suggested_value === 'wordpress', 'the website_platform pre-fill follows');
      const noEvidence = await scan('https://nowhere.example', {
        markdown: LONG_PROSE,
        rawHtml: '<html><head><title>Acme</title></head><body>hi</body></html>',
        metadata: { title: 'Acme', sourceURL: 'https://nowhere.example' },
        json: { business_name: 'Acme', cms_platform: 'WordPress' },
      });
      assert(noEvidence.result.tech_stack === undefined, 'the model saying WordPress with nothing in the source gives no platform');
    }

    // =========================================================
    out('--- 3. summary: kept only when the page\'s own words back it ---');
    {
      const page = visibleMarkdownText(`# Cellino Law\n\n${'Cellino Law is a Sacramento personal injury firm that represents people hurt in car accidents and truck accidents, and families dealing with a wrongful death. '}Our offices serve Sacramento and Fresno. Call for a free consultation about your case.`);
      assert(isGroundedSummary('Cellino Law is a Sacramento personal injury firm that represents people hurt in car accidents.', page), 'a summary lifted from the page is kept');
      assert(isGroundedSummary('Cellino Law is a personal injury firm in Sacramento representing people hurt in accidents.', page), 'a close paraphrase in the page\'s own words is kept');
      assert(!isGroundedSummary('Example Company provides innovative solutions for business challenges, focusing on efficiency and productivity.', visibleMarkdownText('# Example Domain\n\nThis domain is for use in illustrative examples in documents.')), 'the invented example.com summary is refused');
      assert(!isGroundedSummary('Wrongful consultation represents Fresno accidents hurt people truck family', page), 'words scattered across the page fail the neighbouring-words test');
      assert(!isGroundedSummary('Sacramento firm.', page), 'a summary with fewer than 3 content words is refused');
      const thinWithRealWords = await scan('https://thin.example', {
        markdown: 'Cellino Law is a Sacramento personal injury firm.',
        rawHtml: '<html><body>Cellino Law is a Sacramento personal injury firm.</body></html>',
        metadata: { title: 'Cellino Law', sourceURL: 'https://thin.example' },
        json: { business_name: 'Cellino Law', business_summary: 'Cellino Law is a Sacramento personal injury firm.' },
      });
      assert(thinWithRealWords.insights.business_summary === undefined, 'a page under 300 characters keeps no summary even when the words match');
      const full = await scan('https://www.cellinolaw.com', {
        markdown: `# Cellino Law\n\n${LONG_PROSE}`,
        rawHtml: `<html><head><title>Cellino Law</title></head><body>${LONG_PROSE}</body></html>`,
        metadata: { title: 'Cellino Law Personal Injury Attorneys', sourceURL: 'https://www.cellinolaw.com' },
        json: {
          business_name: 'Cellino Law',
          business_summary: 'Our firm represents people hurt in car accidents and truck accidents, and families dealing with a wrongful death.',
        },
      });
      assert(!!full.insights.business_summary && full.insights.business_summary.includes('car accidents'), 'a grounded summary on a full page is kept');
      const formPrompt = await scan('https://www.cellinolaw.com', {
        markdown: `# Cellino Law\n\nFill out the form below and we will respond to you shortly.\n\n${LONG_PROSE}`,
        rawHtml: `<html><body>${LONG_PROSE}</body></html>`,
        metadata: { title: 'Cellino Law', sourceURL: 'https://www.cellinolaw.com' },
        json: { business_name: 'Cellino Law' },
      });
      assert(!/form below|respond to you/i.test(formPrompt.insights.business_summary ?? ''), `a contact-form prompt is not the summary (got ${JSON.stringify(formPrompt.insights.business_summary)})`);
      assert((formPrompt.insights.business_summary ?? '').includes('Northern California'), 'the next real paragraph is used instead');
      const invented = await scan('https://www.cellinolaw.com', {
        markdown: `# Cellino Law\n\n${LONG_PROSE}`,
        rawHtml: `<html><body>${LONG_PROSE}</body></html>`,
        metadata: { title: 'Cellino Law', sourceURL: 'https://www.cellinolaw.com' },
        json: { business_name: 'Cellino Law', business_summary: 'Cellino Law delivers world class legal excellence through innovative strategies and dedicated professionals.' },
      });
      assert(invented.insights.business_summary !== undefined && invented.insights.business_summary.length > 0 && !invented.insights.business_summary.includes('innovative'), 'an invented summary is replaced by a sentence from the page, never kept');
    }

    {
      assert(!passesSummaryHygiene('I was hoping my attorney would help me figure out how I was going to help take care of my family and they did.'), 'a client review in the first person is not the firm\'s summary');
      assert(!passesSummaryHygiene('> Great experience with this firm! In my time of need I felt cared for and well spoken for.'), 'a quoted review block is not a summary');
      assert(!passesSummaryHygiene('Gavin and his crew were absolutely fabulous. I am so happy we chose Superior Comfort for our home.'), 'a customer thank-you is not a summary');
      assert(passesSummaryHygiene('Cellino Law is a personal injury firm that represents people hurt in car and truck accidents across New York.'), 'a firm describing itself passes');
      const r = await scan('https://superiorcomforthvac.com', {
        markdown: `# Superior Comfort\n\n${LONG_PROSE}\n\nGavin and his crew were absolutely fabulous and courteous at our house. I am so happy we chose Superior Comfort for the work.`,
        rawHtml: `<html><body>${LONG_PROSE}<blockquote>Gavin and his crew were absolutely fabulous and courteous at our house. I am so happy we chose Superior Comfort for the work.</blockquote></body></html>`,
        metadata: { title: 'Superior Comfort', sourceURL: 'https://superiorcomforthvac.com' },
        json: { business_name: 'Superior Comfort', business_summary: 'Gavin and his crew were absolutely fabulous and courteous at our house. I am so happy we chose Superior Comfort for the work.' },
      });
      assert(r.insights.business_summary !== undefined && !r.insights.business_summary.includes('Gavin'), `a review the model copied is dropped for the page's own prose (got ${JSON.stringify(r.insights.business_summary)})`);
    }

    // =========================================================
    out('--- 4. locations: kept only when the visible text writes them ---');
    {
      const text = visibleHtmlText('<html><head><script>var c="Seattle";</script></head><body><p>Our offices serve Sacramento, CA and Fresno.</p><a href="/new-york-injury-lawyer/">Learn more</a><p>visit our yorkshire store, or call from new orleans</p></body></html>');
      assert(isGroundedLocation('Sacramento', text), 'a city the page writes is kept');
      assert(isGroundedLocation('Sacramento, CA', text), 'city and state as written are kept');
      assert(!isGroundedLocation('Seattle', text), 'a city only in a script is refused');
      assert(!isGroundedLocation('New York', text), 'a place only in a URL path is refused');
      assert(!isGroundedLocation('York', text), 'a word inside another word ("yorkshire") is refused');
      assert(!isGroundedLocation('New Orleans', text), 'a place written only in lower case is refused');
      const r = await scan('https://www.cellinolaw.com', {
        markdown: `# Cellino Law\n\n${LONG_PROSE}\n\n[Seattle injury help](https://www.cellinolaw.com/seattle/)`,
        rawHtml: `<html><body>${LONG_PROSE}<a href="/new-york/">more</a></body></html>`,
        metadata: { title: 'Cellino Law', sourceURL: 'https://www.cellinolaw.com' },
        json: { business_name: 'Cellino Law', primary_services: ['Car accidents'], locations_cities: ['Sacramento', 'Fresno', 'New York', 'Boston'] },
      });
      const names = [...r.insights.primary_locations, ...r.insights.secondary_locations].map((l) => l.name);
      assert(names.join() === 'Sacramento,Fresno', `only the places on the page remain (got ${names.join()})`);
      assert(String(r.prefill.main_geographical_areas?.suggested_value) === 'Sacramento, Fresno', 'the area pre-fill lists only those');
    }

    {
      const offices = '(716) 931-6139 800 Delaware Ave Buffalo, NY 14209 | 420 Lexington Ave Suite 2001 New York, NY 10170 | 401 Broadhollow Rd Suite 302 Melville, NY 11747 | 1409 Fulton Street Suite 101 Brooklyn, NY 11216 | 2756 Seneca St Buffalo, NY 14224 | 73 State Street Rochester, NY 14614 | 5477 Main St. Amherst, NY 14221 | 52 N. Main St. Fairport, NY 14450 | 42-40 Bell Boulevard, Suite 206 Bayside, New York 11361 | 4251 Big Tree Rd, Buffalo, NY 14219 | call 800 555 0100 today';
      const found = extractStreetAddresses(offices);
      assert(found.length === 10, `all 10 written offices are read from the page text (got ${found.length}: ${found.join(' ; ')})`);
      assert(found[0] === '800 Delaware Ave Buffalo, NY 14209' && found[8] === '42-40 Bell Boulevard, Suite 206 Bayside, New York 11361', 'phone numbers are not part of an address; hyphenated numbers and full state names work');
      assert(extractStreetAddresses('We have 3 offices in Buffalo, NY and served 14209 clients.').length === 0, 'prose with a state and a number is not an address');
      const page = `<html><body><p>${LONG_PROSE}</p><p>${offices}</p></body></html>`;
      const r = await scan('https://www.cellinolaw.com', {
        markdown: LONG_PROSE,
        rawHtml: page,
        metadata: { title: 'Cellino Law', sourceURL: 'https://www.cellinolaw.com' },
        json: {
          business_name: 'Cellino Law',
          office_addresses: ['800 Delaware Ave, Buffalo, NY 14209', '73 State Street, Rochester, NY 14614', '9 Nowhere Rd, Boise, ID 83702'],
        },
      });
      const listed = r.insights.contact_public?.addresses ?? [];
      assert(listed.length === 10, `the model's partial list is completed from the page: 10 offices (got ${listed.length})`);
      assert(!listed.some((a: string) => a.includes('Nowhere')), 'an office the page does not write is still dropped');
      assert(listed.filter((a: string) => a.includes('Delaware')).length === 1, 'an office the model and the page both gave is listed once');
    }

    {
      const text = '(801) 506-0800 Bountiful Good Guys Injury Law 503 W 2600 S #200 Bountiful, UT 84010 Offices 5000 at No. 1,459 ## Offices - Melbourne 927 E New Haven Ave, #201 Melbourne, FL 32901';
      const found = extractStreetAddresses(text);
      assert(found.includes('503 W 2600 S #200 Bountiful, UT 84010'), `the street address starts at its own number, not a phone tail (got ${JSON.stringify(found)})`);
      assert(found.includes('927 E New Haven Ave, #201 Melbourne, FL 32901'), 'a heading and list dash end a candidate address');
      assert(found.length === 2 && !found.some((a) => /0800|##|No\./.test(a)), 'no phone fragment, heading mark or stray number in an address');
    }

    // =========================================================
    out('--- 5. business name: every source, in order; generic titles refused ---');
    {
      const base = { websiteUrl: 'https://www.acmeplumbing.com', pageTitle: 'Best Plumbing Services in Ohio | Acme Plumbing', h1: 'Plumbers You Can Trust' };
      const chain: Array<[string, Record<string, string>]> = [
        ['organization markup', { jsonLdName: 'Org Markup Name', logoAlt: 'Logo Alt Name', ogSiteName: 'Og Site Name', applicationName: 'App Name', websiteName: 'Website Name', copyrightHolder: 'Copyright Name', rawCandidate: 'Raw Name' }],
        ['logo alt text', { logoAlt: 'Logo Alt Name', ogSiteName: 'Og Site Name', applicationName: 'App Name', websiteName: 'Website Name', copyrightHolder: 'Copyright Name', rawCandidate: 'Raw Name' }],
        ['og:site_name', { ogSiteName: 'Og Site Name', applicationName: 'App Name', websiteName: 'Website Name', copyrightHolder: 'Copyright Name', rawCandidate: 'Raw Name' }],
        ['application-name', { applicationName: 'App Name', websiteName: 'Website Name', copyrightHolder: 'Copyright Name', rawCandidate: 'Raw Name' }],
        ['WebSite name', { websiteName: 'Website Name', copyrightHolder: 'Copyright Name', rawCandidate: 'Raw Name' }],
        ['footer copyright holder', { copyrightHolder: 'Copyright Name', rawCandidate: 'Raw Name' }],
        ['the extractor', { rawCandidate: 'Raw Name' }],
      ];
      const expected = ['Org Markup Name', 'Logo Alt Name', 'Og Site Name', 'App Name', 'Website Name', 'Copyright Name', 'Raw Name'];
      chain.forEach(([label, inputs], i) => {
        const got = sanitiseBrandName({ ...base, ...inputs });
        assert(got === expected[i], `${label} wins when nothing above it exists (got ${got})`);
      });
      assert(sanitiseBrandName(base) === 'Acme Plumbing', 'the page title comes only after every site name, and a segment with a name in it is used');
      assert(sanitiseBrandName({ websiteUrl: 'https://www.acmeplumbing.com', pageTitle: 'Best Plumbing Services in Ohio', h1: 'Plumbers You Can Trust' }) === 'Acmeplumbing', 'nothing trustworthy: the domain-based name, as before');

      for (const generic of ['Utah Personal Injury Attorney', 'Texas Personal Injury Law Firm', 'Personal Injury Lawyers In Florida', 'New York HVAC Services', 'HVAC, Plumbing & Electrical New Hampshire', 'Top', 'Top-Rated HVAC, Plumbing & Electrical Services in Flat Rock, MI']) {
        assert(isGenericName(generic), `"${generic}" is a generic title`);
        for (const field of ['jsonLdName', 'logoAlt', 'ogSiteName', 'copyrightHolder', 'rawCandidate'] as const) {
          if (sanitiseBrandName({ websiteUrl: 'https://goodguys.com', [field]: generic }) === generic) assert(false, `"${generic}" refused as ${field}`);
        }
      }
      assert(sanitiseBrandName({ websiteUrl: 'https://goodguys.com', pageTitle: 'Utah Personal Injury Attorney' }) === 'Goodguys', 'a generic page title alone is never the name');
      for (const name of ['Good Guys Injury Law', 'Jim Adler & Associates', 'Reimer Heating, Cooling, Plumbing & Electrical', 'Andrew Pickett Law', 'Heritage Home Service']) {
        assert(!isGenericName(name), `"${name}" is a real name`);
      }
      assert(sanitiseBrandName({ websiteUrl: 'https://www.andrewpickettlaw.com', pageTitle: 'Melbourne Car Accident and Personal Injury Lawyer', h1: 'Melbourne Injury Lawyer' }) === 'Andrewpickettlaw', 'a city plus a practice area with no name in it is refused even without a state');
      assert(sanitiseBrandName({ websiteUrl: 'https://junglelaw.com', rawCandidate: 'Jungle Law' }) === 'Jungle Law', 'a short real name that shares a word with the domain is kept');
      assert(sanitiseBrandName({ websiteUrl: 'https://goodguys.com', ogSiteName: 'Superior Comfort Heating and Cooling |' }) === 'Superior Comfort Heating and Cooling', 'trailing separators are trimmed');
      assert(sanitiseBrandName({ websiteUrl: 'https://cellinolaw.com', jsonLdName: 'Cellino Law Injury Attorneys', ogSiteName: 'Cellino Law' }) === 'Cellino Law', 'a short label beats the same name with services listed');
      assert(sanitiseBrandName({ websiteUrl: 'https://cellinolaw.com', jsonLdName: 'Cellino Law Injury Attorneys' }) === 'Cellino Law Injury Attorneys', 'the long form is used when the site gives nothing shorter');
      assert(sanitiseBrandName({ websiteUrl: 'https://reimerhvac.com', jsonLdName: 'Reimer Heating, Cooling, Plumbing & Electrical', logoAlt: 'Reimer', copyrightHolder: 'Reimer Heating, Cooling, Plumbing & Electrical' }) === 'Reimer', 'Reimer: the markup name lists services, the logo gives the short label');
      assert(sanitiseBrandName({ websiteUrl: 'https://reimerhvac.com', jsonLdName: 'Reimer Heating, Cooling, Plumbing & Electrical', ogSiteName: 'Reimer Heating, Cooling, Plumbing & Electrical' }) === 'Reimer Heating, Cooling, Plumbing & Electrical', 'Reimer: with no short label the site\'s own long name is kept');

      const names = extractSiteNames(
        '<html><head><meta name="application-name" content="App &amp; Co"><meta property="og:site_name" content="Og Name"></head><body>' +
          '<img class="icon" src="/a.png" alt="Some icon"><img src="/header_logo_RGB.png" alt="heritage_fulllogo_RGB 1"><img class="site-logo" src="/l.png" alt="new Smith &amp; Sons logo">' +
          '<footer><p>Powered by Vendor</p><p>&copy; 2024 Smith &amp; Sons, LLC. All rights reserved.</p></footer></body></html>',
      );
      assert(names.applicationName === 'App & Co' && names.ogSiteName === 'Og Name', 'application-name and og:site_name read from the HTML');
      assert(names.logoAlt === 'Smith & Sons', `logo alt: file-name alts skipped, "new … logo" trimmed (got ${names.logoAlt})`);
      assert(names.copyrightHolder === 'Smith & Sons, LLC', `copyright holder read from the footer (got ${names.copyrightHolder})`);
      assert(extractJsonLdName('<script type="application/ld+json">{"@type":"LegalService","name":"Pickett Law"}</script>') === 'Pickett Law', 'a LegalService node counts as organization markup');
    }

    // =========================================================
    out('--- 6. the named sites, from their real HTML, through the provider ---');
    {
      const sites: Array<{ site: string; url: string; title: string; llmName: string; want: string }> = [
        { site: 'christensenhymas.com', url: 'https://christensenhymas.com', title: 'Utah Personal Injury Attorney', llmName: 'Utah Personal Injury Attorney', want: 'Good Guys Injury Law' },
        { site: 'jimadler.com', url: 'https://www.jimadler.com', title: 'Texas Personal Injury Lawyer | Jim Adler, The Texas Hammer®', llmName: 'Texas Personal Injury Law Firm', want: 'Jim Adler & Associates' },
        { site: 'andrewpickettlaw.com', url: 'https://www.andrewpickettlaw.com', title: 'Melbourne Car Accident and Personal Injury Lawyer | Andrew Pickett Law', llmName: 'Personal Injury Lawyers In Florida', want: 'Andrew Pickett Law' },
        { site: 'reimerhvac.com', url: 'https://reimerhvac.com', title: 'HVAC, Plumbing, Drain & Electrical Services in Buffalo, NY | Reimer', llmName: 'New York HVAC Services', want: 'Reimer' },
        { site: 'justcallheritage.com', url: 'https://justcallheritage.com', title: 'HVAC, Plumbing & Electrical New Hampshire | Heritage Home Service', llmName: 'HVAC, Plumbing & Electrical New Hampshire', want: 'Heritage Home Service' },
        { site: 'superiorcomforthvac.com', url: 'https://www.superiorcomforthvac.com', title: 'Top-Rated HVAC, Plumbing & Electrical Services in Flat Rock, MI | Superior Comfort', llmName: 'Top', want: 'Superior Comfort Heating and Cooling' },
        { site: 'cellinolaw.com', url: 'https://www.cellinolaw.com', title: 'Cellino Law Personal Injury Attorneys', llmName: 'Cellino Law', want: 'Cellino Law' },
      ];
      for (const s of sites) {
        const html = fixture(s.site);
        const r = await scan(s.url, {
          markdown: LONG_PROSE,
          rawHtml: html,
          metadata: { title: s.title, sourceURL: s.url },
          json: { business_name: s.llmName },
        });
        assert(r.insights.brand_name === s.want, `${s.site}: "${r.insights.brand_name}" (want "${s.want}")`);
        assert(r.prefill.business_name?.suggested_value === s.want, `${s.site}: the business_name pre-fill is the same`);
        const noMarkup = html.replace(/<script[^>]*ld\+json[\s\S]*?<\/script>/g, '');
        const second = await scan(s.url, { markdown: LONG_PROSE, rawHtml: noMarkup, metadata: { title: s.title, sourceURL: s.url }, json: { business_name: s.llmName } });
        origLog(`        without organization markup: "${second.insights.brand_name}"`);
        assert(!isGenericName(second.insights.brand_name ?? ''), `${s.site}: without organization markup the name is still not a generic title`);
      }
    }
  } finally {
    console.log = origLog;
    globalThis.fetch = realFetch;
  }
  console.log('[[SUITE-END]] sections=6');
  process.exit(process.exitCode ?? 0);
}

main().catch((e) => { console.log = origLog; console.error(e); process.exit(1); });
