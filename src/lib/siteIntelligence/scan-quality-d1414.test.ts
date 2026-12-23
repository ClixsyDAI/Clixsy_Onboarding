// Run: npx tsx src/lib/siteIntelligence/scan-quality-d1414.test.ts
//
// D14.14. Three scan-quality problems a strict critic found on production, each
// covered from trimmed copies of the real public homepages in fixtures/ (head
// metadata, JSON-LD, text, tel: links, font rules). fetch is stubbed; nothing
// touches the network. Sections:
//   1. summary: cookie-banner / consent text is never the summary, and a summary
//      is grounded as a whole (injury-attorneys.com)
//   2. addresses: only an address the site writes as one address (andrewpickettlaw.com)
//   3. phone and font: only what the site's HTML writes or declares (reimerhvac.com)
//   4. fonts: only what the site itself serves, never a third-party widget's (andrewpickettlaw.com)
//   5. phone: the site's main number beats a number found on one subpage (reimerhvac.com)

process.env.FIRECRAWL_API_KEY = 'fc-test-key-not-real';

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { FirecrawlProvider } from './providers/firecrawl';
import { groundAddress, addressSearchText, structuredAddresses, extractStreetAddresses, isDeclaredFont, isGroundedPhone, isGroundedSummary, phoneEvidenceText, visibleHtmlText } from './grounding';
import { passesSummaryHygiene } from './extraction-sanitisers';
import { isNonPublicAddress, readCapped, setHostResolver } from './first-party-style';
import { dedupeOfficeAddresses } from './grounding';
import { fallbackFaceFamily, realFontFamily } from './branding-extractor';

console.log('[[SUITE-CONTRACT]] sections=12');

const origLog = console.log;
function assert(cond: boolean, label: string) {
  origLog(`  ${cond ? 'PASS' : 'FAIL'}  ${label}`);
  if (!cond) process.exitCode = 1;
}

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}.html`, import.meta.url)), 'utf8');

/** Markdown as Firecrawl renders a page: block elements become paragraphs, tags and link targets go. */
function toMarkdown(html: string): string {
  const body = html.split('<body')[1] ?? html;
  return body
    .replace(/<a(?: href="[^"]*")?>\s*/gi, '[').replace(/\s*<\/a>/gi, '](/x)')
    .replace(/<h([1-6])>/gi, (_m, n: string) => `\n\n${'#'.repeat(Number(n))} `)
    .replace(/<\/(?:p|li|h[1-6]|section|footer|ul)>/gi, '\n\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n');
}

/** What the stubbed resolver answers; any other host is public. */
const PRIVATE_HOSTS: Record<string, string[]> = {
  'rebind.example': ['127.0.0.1'],
  'loopback6.example': ['::1'],
  'mapped.example': ['::ffff:127.0.0.1'],
  'mappedhex.example': ['::ffff:7f00:1'],
  'ula.example': ['fd12:3456::1'],
  'linklocal.example': ['fe80::1'],
  'mixed.example': ['93.184.216.34', '10.0.0.1'],
  'unspecified.example': ['0.0.0.0'],
  'unspecified6.example': ['::'],
  'metadata.example': ['169.254.169.254'],
  'cgnat.example': ['100.64.0.1'],
  'lan.example': ['192.168.1.20'],
  'internal.andrewpickettlaw.com': ['10.1.2.3'],
};

const realFetch = globalThis.fetch;
interface ScanOptions {
  /** What the site itself serves (page and stylesheets), by URL. Anything else answers like Firecrawl does. */
  served?: Record<string, string | (() => Response)>;
  markdown?: string;
  rawHtml?: string;
  /** Pages the map lists, with the markdown Firecrawl returns for each. */
  pages?: Record<string, string>;
  /** Every URL the scan asked for. */
  seen?: string[];
  /** The init each direct request to the site was made with. */
  inits?: Array<{ url: string; redirect?: string }>;
}
async function scan(url: string, html: string, json: Record<string, unknown>, title: string, opts: ScanOptions = {}) {
  let first = true;
  globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
    const target = String(input);
    opts.seen?.push(target);
    if (opts.served && target in opts.served) {
      opts.inits?.push({ url: target, redirect: (init as { redirect?: string } | undefined)?.redirect });
      const entry = opts.served[target];
      if (typeof entry === 'function') return entry();
      if (entry.startsWith('redirect:')) return new Response(null, { status: 302, headers: { location: entry.slice(9) } });
      return new Response(entry, { status: 200, headers: { 'content-type': target.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8' } });
    }
    if (target.endsWith('/v2/map')) return new Response(JSON.stringify({ success: true, links: Object.keys(opts.pages ?? {}).map((u) => ({ url: u })) }), { status: 200 });
    if (first) {
      first = false;
      return new Response(JSON.stringify({ success: true, data: { markdown: opts.markdown ?? toMarkdown(html), rawHtml: opts.rawHtml ?? html, metadata: { title, sourceURL: url }, json } }), { status: 200 });
    }
    const pageUrl = init?.body ? (JSON.parse(init.body) as { url?: string }).url : undefined;
    return new Response(JSON.stringify({ success: true, data: { markdown: (pageUrl && opts.pages?.[pageUrl]) || '' } }), { status: 200 });
  }) as typeof fetch;
  return new FirecrawlProvider().run(url);
}

async function main() {
  setHostResolver(async (host) => PRIVATE_HOSTS[host] ?? ['93.184.216.34']);
  console.log = () => {};
  const out = (...a: unknown[]) => origLog(...a);
  console.warn = () => {};
  try {
    // =========================================================
    out('--- 1. summary: no cookie or consent text; grounded as a whole (injury-attorneys.com) ---');
    {
      const cookie = 'The technical storage or access is strictly necessary for the legitimate purpose of enabling the use of a specific service explicitly requested by the subscriber or user, or for the sole purpose of carrying out the transmission of a communication over an electronic communications network.';
      const banners = [
        cookie,
        'To provide the best experiences, we use technologies like cookies to store and/or access device information. Consenting to these technologies will allow us to process data such as browsing behavior or unique IDs on this site.',
        'We use cookies to improve your experience. Your privacy matters to us; read our privacy notice to learn how we handle personal information under the CCPA and GDPR.',
        'This website uses cookies to ensure you get the best experience on our website.',
        'Statistics The technical storage or access that is used exclusively for statistical purposes on this site.',
      ];
      for (const b of banners) assert(!passesSummaryHygiene(b), `banner text refused as a summary: "${b.slice(0, 60)}..."`);
      assert(!passesSummaryHygiene('OUR RECORD-BREAKING SETTLEMENTS IN SACRAMENTO $32M'), 'a heading set in capitals is not a summary');
      assert(passesSummaryHygiene('We bake fresh chocolate chip cookies every morning for the neighborhood and ship them across the state.'), 'a business that sells cookies is not refused');
      assert(passesSummaryHygiene('Demas Law Group represents people injured in car, truck and motorcycle accidents in Sacramento and the surrounding area.'), 'a firm describing itself passes');

      const glued = 'AcceptDenyView preferencesSave preferences View preferences';
      const labelRuns = [
        glued,
        'Accept all Reject all Customize',
        'Allow all cookiesDeny',
        'Manage consent Preferences Save',
        'Accept Decline Settings Close',
        'Opt out Manage preferences Save and close',
        'Allow all Deny all Cookie settings',
      ];
      for (const t of labelRuns) assert(!passesSummaryHygiene(t), `consent-manager label run refused as a summary: "${t}"`);
      assert(!passesSummaryHygiene('Sacramento Personal Injury Lawyers Car Accident Attorneys'), 'a keyword run with no sentence words is not a summary');
      assert(passesSummaryHygiene('Injured in Sacramento? Contact our personal injury lawyers at Demas Law Group for personalized legal support and maximum compensation. Free consultation.'), 'a law firm description passes');
      assert(passesSummaryHygiene('Reimer Heating, Cooling, Plumbing and Electrical has served homeowners across Western New York for more than 80 years, with same-day repairs and honest pricing.'), 'an HVAC company description passes');
      assert(passesSummaryHygiene('We manage your claim from the first call, so you can save your energy for recovery and view every update online.'), 'prose that happens to use button words passes');

      const html = fixture('injury-attorneys.com');
      const withDialog = html.replace(/(<body[^>]*>)/, `$1<div class="consent"><p>${glued}</p></div>`);
      const metaDescription = 'Injured in Sacramento? Contact our personal injury lawyers at Demas Law Group for personalized legal support and maximum compensation. Free consultation.';
      const rd = await scan('https://www.injury-attorneys.com', withDialog, { business_name: 'Demas Law Group, P.C.', business_summary: glued }, 'Sacramento Personal Injury Lawyers | Demas Law Group, P.C.');
      assert(rd.insights?.business_summary === metaDescription, `a consent dialog's labels are never the summary; the site's own description is (got ${JSON.stringify(rd.insights?.business_summary)})`);
      assert(visibleHtmlText(html).includes('technical storage or access is strictly necessary'), 'the real page carries the cookie-manager text');
      const r = await scan('https://www.injury-attorneys.com', html, {
        business_name: 'Demas Law Group, P.C.',
        business_summary: cookie,
        phone: '(916) 444-0100',
        office_addresses: [
          '701 Howe Ave, Suite A-1, Sacramento, CA, 95825',
          '1100 Melody Ln, Suite 208, Roseville, CA, 95678-5203',
          '9381 E. Stockton Blvd., Suite 212, Elk Grove, CA, 95624',
          '3841 N Freeway Blvd Suite #100, Sacramento, CA 95834',
          '5000 Windplay Dr suite 206, El Dorado Hills, CA, 95762',
        ],
      }, 'Sacramento Personal Injury Lawyers | Demas Law Group, P.C.');
      const summary = r.insights?.business_summary ?? '';
      assert(!/technical storage|cookie|consent|legitimate purpose|subscriber/i.test(summary), `the scan's summary is not cookie or consent text (got ${JSON.stringify(summary)})`);
      assert(r.insights?.brand_name === 'Demas Law Group, P.C.', `the name is kept (got ${r.insights?.brand_name})`);
      assert(r.insights?.contact_public?.phone === '(916) 444-0100', `the phone is kept (got ${r.insights?.contact_public?.phone})`);
      assert(r.insights?.contact_public?.addresses?.length === 5, `the five real office addresses are kept (got ${r.insights?.contact_public?.addresses?.length})`);
      assert(r.tech_stack?.cms === 'WordPress', `the platform is kept (got ${r.tech_stack?.cms})`);

      const filler = 'Our attorneys handle every stage of the claim, from the first call to the final settlement. '.repeat(14);
      const page = `Demas Law Group is a Sacramento personal injury firm. ${filler} Free consultation for every injured person who contacts the office. ${filler} Maximum compensation is the goal of every case.`;
      assert(isGroundedSummary('Demas Law Group is a Sacramento personal injury firm.', page), 'a sentence the page writes is grounded');
      assert(isGroundedSummary('Demas Law Group is a Sacramento personal injury firm. Our attorneys handle every stage of the claim.', page), 'a summary lifted from one stretch of the page is grounded');
      assert(!isGroundedSummary('Demas Law Group Sacramento personal injury firm offering free consultation and maximum compensation goal.', page), 'phrases stitched together from different places on the page are not');
    }

    // =========================================================
    out('--- 2. addresses: only one the site writes as one address (andrewpickettlaw.com) ---');
    {
      const html = fixture('andrewpickettlaw.com.page');
      const real = ['927 E New Haven Ave, #201, Melbourne, FL 32901', '605 S Palm Ave, Titusville, FL 32796', '1384 Heritage Acres Blvd, Suite D, Rockledge, FL 32955'];
      const r = await scan('https://andrewpickettlaw.com', html, {
        business_name: 'Andrew Pickett Law',
        office_addresses: [
          ...real,
          '927 E New Haven Ave, Titusville, FL 32796',
          '605 S Palm Ave, Suite D, Rockledge, FL 32955',
          '1384 Heritage Acres Blvd, Melbourne, FL 32901',
        ],
      }, 'Melbourne Car Accident and Personal Injury Lawyer | Andrew Pickett Law');
      const listed = r.insights?.contact_public?.addresses ?? [];
      const zips = listed.map((a) => a.match(/\d{5}/)?.[0]).sort().join();
      assert(listed.length === 3, `exactly the 3 real offices are listed (got ${listed.length}: ${listed.join(' ; ')})`);
      assert(zips === '32796,32901,32955', `one address per real ZIP (got ${zips})`);
      for (const a of listed) assert(/^(927 E New Haven|605 S Palm|1384 Heritage Acres)/.test(a) && (a.includes('32901') ? a.includes('New Haven') : a.includes('32796') ? a.includes('Palm') : a.includes('Heritage')), `"${a}" keeps its own street, city and ZIP`);

      const text = addressSearchText([{ text: toMarkdown(html), markdown: true }, { text: visibleHtmlText(html) }, ...structuredAddresses(html).map((t) => ({ text: t }))]);
      const pageAddresses = [...structuredAddresses(html), ...extractStreetAddresses(visibleHtmlText(html))];
      assert(structuredAddresses(html).includes('605 S Palm Ave, Titusville, FL 32796'), 'JSON-LD PostalAddress objects are read one address each');
      assert(groundAddress('605 S Palm Ave, Titusville, FL 32796', text, pageAddresses) === '605 S Palm Ave, Titusville, FL 32796', 'an address written as one address is kept');
      assert(groundAddress('605 S Palm Ave, Melbourne, FL 32901', text, pageAddresses) === undefined, 'street of one office with the city and ZIP of another is dropped');
      assert(groundAddress('927 E New Haven Ave, Titusville, FL 32796', text, pageAddresses) === undefined, 'the reverse stitch is dropped');
      assert(groundAddress('927 E New Haven Ave, Melbourne, FL 32901', text, pageAddresses)?.includes('#201') === true, 'a real address missing its suite is replaced by the page\'s own full address');
      assert(groundAddress('2 Rochester, NY 14623', 'location 2 rochester ny 14623', []) === undefined, 'a number and a city with no street is not an address');
    }

    // =========================================================
    out('--- 3. phone and font: only what the site writes or declares (reimerhvac.com) ---');
    {
      const html = fixture('reimerhvac.com.page');
      const notOnPage = '(518) 555-0142';
      assert(!/518\D{0,3}555\D{0,3}0142/.test(html), 'the homepage fixture does not carry the synthetic number (the live site shows (518) 213-3773 only on /maintenance/)');
      const r = await scan('https://reimerhvac.com', html, {
        business_name: 'Reimer',
        phone: notOnPage,
        fonts: ['Aktiv Grotesk', 'Montserrat Grotesk Roboto', 'Neue Aktiv', 'Roboto'],
      }, 'HVAC, Plumbing, Drain & Electrical Services in Buffalo, NY | Reimer');
      const phone = r.insights?.contact_public?.phone;
      assert(phone !== notOnPage, `a phone that is not on the scanned page is dropped (got ${phone})`);
      assert(!phone || isGroundedPhone(phone, html), `any phone kept is one the page writes (got ${phone})`);
      const noPhones = html.replace(/\+?1?[-.\s]?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}/g, '').replace(/tel:[^"]*/g, '#');
      assert(!/\d{3}\D{0,3}\d{3}\D{0,3}\d{4}/.test(visibleHtmlText(noPhones)) && !/tel:/.test(noPhones), 'the copy of the homepage with every phone number removed carries none');
      const bare = await scan('https://reimerhvac.com', noPhones, { business_name: 'Reimer', phone: notOnPage }, 'HVAC, Plumbing, Drain & Electrical Services in Buffalo, NY | Reimer');
      assert(bare.insights?.contact_public?.phone === undefined, `a model phone on a page that writes no phone is dropped, not shown (got ${bare.insights?.contact_public?.phone})`);
      const fonts = r.branding?.fonts ?? [];
      assert(!fonts.some((f) => /Roboto|Montserrat|Neue Aktiv/.test(f)), `no font the CSS does not declare (got ${fonts.join(' | ')})`);
      assert(fonts.includes('Aktiv Grotesk'), `a declared font is kept (got ${fonts.join(' | ')})`);

      assert(isGroundedPhone('(716) 272-2371', html), 'a number written in a tel: link is grounded');
      assert(isGroundedPhone('+1 518-310-2371', html), 'a number written with other separators is grounded');
      assert(!isGroundedPhone('(518) 213-3773', 'ids 51821 and 33773 and 5182133 773 on the page'), 'digits scattered through the page are not a phone number');
      assert(!isGroundedPhone('(518) 213-3773', '<svg viewBox="0 0 24 24"><path d="M518 213 3773 5182133773"/></svg><a href="tel:+15183102371">x</a>'), 'digits inside graphics data are not a phone number');
      assert(!isGroundedPhone('(518) 213-3773', phoneEvidenceText('<img src="/uploads/518-213-3773.jpg"><script>var x="518.213.3773"</script><p>Call us</p>')), 'a number only in an image URL or a script is not a phone number');
      assert(isGroundedPhone('(518) 213-3773', phoneEvidenceText('<script type="application/ld+json">{"telephone":"+1-518-213-3773"}</script>')), 'a structured-data telephone is grounded');
      assert(isGroundedPhone('(518) 213-3773', phoneEvidenceText('<a href="tel:+15182133773">Call</a>')), 'a tel: link is grounded');
      assert(isDeclaredFont('Aktiv Grotesk', 'a{font-family:"Aktiv Grotesk",sans-serif}'), 'a font-family value declares a font');
      assert(isDeclaredFont('Open Sans', '<link href="https://fonts.googleapis.com/css2?family=Open+Sans:wght@400;700&display=swap" rel="stylesheet">'), 'a Google Fonts link declares a font');
      assert(isDeclaredFont('Base Neue Trial', ':root{--wp--preset--font-family--base: Base Neue Trial, sans-serif}'), 'a font custom property declares a font');
      assert(!isDeclaredFont('Grotesk Aktiv', 'a{font-family:"Aktiv Grotesk"}<p>Grotesk Aktiv</p>'), 'a garbled name made of declared words is not declared');
    }

    // =========================================================
    out('--- 4. fonts: only what the site serves, never a third-party widget\'s (andrewpickettlaw.com) ---');
    {
      const served = fixture('andrewpickettlaw.com.served');
      const css = readFileSync(fileURLToPath(new URL('./fixtures/andrewpickettlaw.com.css', import.meta.url)), 'utf8');
      const widget = '<style>#fd-chat-tab .fd-header{font-family:"Open Sans",Arial,sans-serif;font-size:14px}</style><div id="fd-chat-tab"><div class="fd-header">Chat with us</div></div>';
      const rendered = served.replace('</body>', `${widget}</body>`);
      assert(isDeclaredFont('Open Sans', rendered) && !isDeclaredFont('Open Sans', served + css), 'the rendered page declares Open Sans only through the injected chat widget');
      const r = await scan('https://www.andrewpickettlaw.com', rendered, { business_name: 'Andrew Pickett Law', fonts: ['Open Sans', 'Archivo'] }, 'Melbourne Car Accident and Personal Injury Lawyer | Andrew Pickett Law', {
        served: { 'https://www.andrewpickettlaw.com': served, 'https://www.andrewpickettlaw.com/_astro/LeadFormRuntime.DMTIa47L.css': css },
      });
      const fonts = r.branding?.fonts ?? [];
      assert(!fonts.includes('Open Sans'), `a font only a third-party widget injects is not the site's font (got ${fonts.join(' | ')})`);
      assert(fonts.includes('Archivo'), `the font the site's own stylesheet declares is kept (got ${fonts.join(' | ')})`);
      const det = await scan('https://www.andrewpickettlaw.com', rendered, { business_name: 'Andrew Pickett Law' }, 'Melbourne Car Accident and Personal Injury Lawyer | Andrew Pickett Law', {
        served: { 'https://www.andrewpickettlaw.com': served, 'https://www.andrewpickettlaw.com/_astro/LeadFormRuntime.DMTIa47L.css': css },
      });
      const detFonts = det.branding?.fonts ?? [];
      assert(!detFonts.includes('Open Sans'), `the CSS extractor does not report the widget's font either (got ${detFonts.join(' | ')})`);
      assert(detFonts.includes('Archivo'), `the CSS extractor finds the site's own font in its stylesheet (got ${detFonts.join(' | ')})`);
      const private1 = ['http://10.0.0.5/', 'http://169.254.169.254/latest/meta-data/', 'http://localhost:8080/', 'https://evil.example.net/'];
      for (const target of private1) {
        const seen: string[] = [];
        const via = await scan('https://www.andrewpickettlaw.com', rendered, { business_name: 'Andrew Pickett Law', fonts: ['Archivo'] }, 'Andrew Pickett Law', {
          served: { 'https://www.andrewpickettlaw.com': `redirect:${target}`, [target]: served },
          seen,
        });
        assert(!seen.includes(target), `a redirect to ${target} is not followed`);
        assert(via.insights?.brand_name === 'Andrew Pickett Law', `the scan still completes after a redirect to ${target} (got ${via.insights?.brand_name})`);
      }
      const hops: string[] = [];
      await scan('https://www.andrewpickettlaw.com', rendered, { business_name: 'Andrew Pickett Law' }, 'Andrew Pickett Law', {
        served: { 'https://www.andrewpickettlaw.com': 'redirect:https://www.andrewpickettlaw.com/a', 'https://www.andrewpickettlaw.com/a': 'redirect:https://www.andrewpickettlaw.com/b', 'https://www.andrewpickettlaw.com/b': 'redirect:https://www.andrewpickettlaw.com/c', 'https://www.andrewpickettlaw.com/c': 'redirect:https://www.andrewpickettlaw.com/d', 'https://www.andrewpickettlaw.com/d': served },
        seen: hops,
      });
      assert(!hops.includes('https://www.andrewpickettlaw.com/d'), 'no more than 3 redirects are followed');
      const blocked = await scan('https://www.andrewpickettlaw.com', rendered, { business_name: 'Andrew Pickett Law', fonts: ['Open Sans'] }, 'Andrew Pickett Law', {
        served: { 'https://www.andrewpickettlaw.com': '<html><head><title>Attention Required! | Cloudflare</title></head></html>' },
      });
      assert(Array.isArray(blocked.branding?.fonts), 'a blocked fetch of the served page does not fail the scan');
    }

    // =========================================================
    out('--- 5. phone: the main number beats a number found on one subpage (reimerhvac.com) ---');
    {
      const home = 'https://reimerhvac.com';
      const maintenance = `${home}/maintenance/`;
      const homeMarkdown = '# Reimer Heating, Cooling, Plumbing and Electrical\n\n[Call Now](tel:(716) 272-2371)\n\nReimer serves homeowners across Western New York with heating, cooling, plumbing and electrical repairs.\n';
      const pages = { [`${home}/`]: '', [maintenance]: '# Maintenance plans\n\nJoin the Reimer maintenance plan. Call (518) 213-3773 Today to enrol in the plan.\n' };
      const r = await scan(home, '<html><head><title>Reimer</title></head><body></body></html>', { business_name: 'Reimer' }, 'Reimer', { markdown: homeMarkdown, rawHtml: '', pages });
      assert(r.insights?.contact_public?.phone === '(716) 272-2371', `the homepage's own number is the phone, not the one on /maintenance/ (got ${r.insights?.contact_public?.phone})`);

      const homeOnlyOnSubpage = await scan(home, '<html><head><title>Reimer</title></head><body></body></html>', { business_name: 'Reimer' }, 'Reimer', { markdown: '# Reimer\n\nHeating and cooling across Western New York for homeowners.\n', rawHtml: '', pages });
      assert(homeOnlyOnSubpage.insights?.contact_public?.phone === '(518) 213-3773', `a number from a subpage is the fallback when the homepage has none (got ${homeOnlyOnSubpage.insights?.contact_public?.phone})`);

      const html = fixture('reimerhvac.com.page');
      const noPhones = html.replace(/\+?1?[-.\s]?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}/g, '').replace(/tel:[^"]*/g, '#').replace('</html>', '<p>Licence 51855 and permit 50142</p></html>');
      const scattered = await scan(home, noPhones, { business_name: 'Reimer', phone: '(518) 555-0142' }, 'Reimer');
      assert(scattered.insights?.contact_public?.phone === undefined, `digits that only line up across separate numbers on the page are not the model's phone (got ${scattered.insights?.contact_public?.phone})`);
    }

    // =========================================================
    out('--- 6. phone: the served homepage is read when Firecrawl\'s copy lacks the header (reimerhvac.com) ---');
    {
      const home = 'https://reimerhvac.com';
      const html = fixture('reimerhvac.com.page');
      const pages = { [`${home}/`]: '', [`${home}/maintenance/`]: '# Maintenance plans\n\nJoin the Reimer maintenance plan. Call (518) 213-3773 Today to enrol in the plan.\n' };
      const noHeader = { markdown: '# Reimer Heating, Cooling, Plumbing and Electrical\n\nReimer serves homeowners across Western New York with heating, cooling, plumbing and electrical repairs.\n', rawHtml: '<html><head><title>Reimer</title></head><body><main><h1>Reimer</h1></main></body></html>', pages };
      const r = await scan(home, noHeader.rawHtml, { business_name: 'Reimer' }, 'Reimer', { ...noHeader, served: { [home]: html } });
      assert(r.insights?.contact_public?.phone === '(716) 272-2371', `a homepage whose Firecrawl copy has no header gives the number in the served header, not the one on /maintenance/ (got ${r.insights?.contact_public?.phone})`);
      const none = await scan(home, noHeader.rawHtml, { business_name: 'Reimer' }, 'Reimer', { ...noHeader, served: { [home]: '<html><head><title>Reimer</title></head><body><p>Heating and cooling.</p></body></html>' } });
      assert(none.insights?.contact_public?.phone === '(518) 213-3773', `a subpage number still wins when neither copy of the homepage has one (got ${none.insights?.contact_public?.phone})`);
      const visible = await scan(home, '<html><head><title>Reimer</title></head><body></body></html>', { business_name: 'Reimer' }, 'Reimer', { markdown: '# Reimer\n\n[Call Now](tel:+17162722371)\n\nOffice line (585) 466-2180 for service across Western New York homes.\n', rawHtml: '' });
      assert(visible.insights?.contact_public?.phone === '(585) 466-2180', `a number the homepage writes out beats the target of a tel: link (got ${visible.insights?.contact_public?.phone})`);
    }

    // =========================================================
    out('--- 7. the direct fetch of the site: DNS-resolved private hosts, redirects, body size ---');
    {
      const served = fixture('andrewpickettlaw.com.served');
      const rendered = served;
      for (const host of Object.keys(PRIVATE_HOSTS).filter((h) => !h.startsWith('internal.'))) {
        const url = `https://${host}`;
        const seen: string[] = [];
        const r = await scan(url, rendered, { business_name: 'Andrew Pickett Law' }, 'Andrew Pickett Law', { served: { [url]: served }, seen });
        assert(!seen.includes(url), `a host that resolves to ${PRIVATE_HOSTS[host].join(' and ')} (${host}) is never fetched`);
        assert(!!r.insights?.brand_name, `the scan still completes for ${host} (got ${r.insights?.brand_name})`);
      }
      const ok: string[] = [];
      await scan('https://www.andrewpickettlaw.com', rendered, { business_name: 'Andrew Pickett Law' }, 'Andrew Pickett Law', { served: { 'https://www.andrewpickettlaw.com': served }, seen: ok });
      assert(ok.includes('https://www.andrewpickettlaw.com'), 'a host that resolves to a public address is fetched');
      const hop: string[] = [];
      await scan('https://www.andrewpickettlaw.com', rendered, { business_name: 'Andrew Pickett Law' }, 'Andrew Pickett Law', { served: { 'https://www.andrewpickettlaw.com': 'redirect:https://internal.andrewpickettlaw.com/', 'https://internal.andrewpickettlaw.com/': served }, seen: hop });
      assert(!hop.includes('https://internal.andrewpickettlaw.com/'), 'a redirect to a same-site name that resolves to a private address is not followed');
      for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '224.0.0.1', '::', '::1', 'fe80::1', 'fc00::1', 'fd12::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:a00:1', '64:ff9b::7f00:1', '2002:7f00:1::', 'not an address']) {
        assert(isNonPublicAddress(a), `${a} is refused`);
      }
      for (const a of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '100.63.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
        assert(!isNonPublicAddress(a), `${a} is allowed`);
      }

      const inits: Array<{ url: string; redirect?: string }> = [];
      await scan('https://www.andrewpickettlaw.com', rendered, { business_name: 'Andrew Pickett Law' }, 'Andrew Pickett Law', {
        served: { 'https://www.andrewpickettlaw.com': served, 'https://www.andrewpickettlaw.com/_astro/LeadFormRuntime.DMTIa47L.css': '/* css */' },
        inits,
      });
      assert(inits.length >= 2 && inits.every((i) => i.redirect === 'manual'), `the page and its stylesheet are fetched with redirect: 'manual' (got ${JSON.stringify(inits.map((i) => i.redirect))})`);

      let pulled = 0;
      const big = () => new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled++;
          controller.enqueue(new TextEncoder().encode(pulled === 1 ? `<html><head><title>x</title></head><body>${'a'.repeat(65_000)}` : 'a'.repeat(65_536)));
          if (pulled >= 400) controller.close();
        },
      }), { status: 200, headers: { 'content-type': 'text/html' } });
      await scan('https://www.andrewpickettlaw.com', rendered, { business_name: 'Andrew Pickett Law' }, 'Andrew Pickett Law', { served: { 'https://www.andrewpickettlaw.com': big } });
      assert(pulled > 0 && pulled <= 40, `a page far over the size cap is not read to the end (read ${pulled} of 400 chunks)`);
      const capped = await readCapped(new Response('abcdefghij'), 4);
      assert(capped === 'abcd', `readCapped keeps only the first bytes (got ${JSON.stringify(capped)})`);
    }

    // =========================================================
    out('--- 8. phone: the number the site serves beats the one a script puts in the rendered header (reimerhvac.com) ---');
    {
      const home = 'https://reimerhvac.com';
      const served = fixture('reimerhvac.com.served-header');
      const rendered = served.replaceAll('(716) 272-2371', '(518) 213-3773');
      assert(!rendered.includes('716') && rendered.includes('(518) 213-3773'), 'the rendered copy carries the swapped header number');
      const markdown = '# Reimer Heating, Cooling, Plumbing and Electrical\n\nSince 1921, Reimer has provided Buffalo and Erie County communities with knowledgeable, reliable, and fast home services.\n';
      const r = await scan(home, rendered, { business_name: 'Reimer', phone: '(518) 213-3773' }, 'Reimer', { markdown, rawHtml: rendered, served: { [home]: served } });
      assert(r.insights?.contact_public?.phone === '(716) 272-2371', `the header number the site serves wins over the swapped number in Firecrawl's rendered copy (got ${r.insights?.contact_public?.phone})`);
      const same = await scan(home, rendered, { business_name: 'Reimer', phone: '(518) 213-3773' }, 'Reimer', { markdown, rawHtml: rendered });
      assert(same.insights?.contact_public?.phone === '(518) 213-3773', `with nothing served to compare, the rendered header number is kept (got ${same.insights?.contact_public?.phone})`);
    }

    // =========================================================
    out('--- 9. phone: an injected number loses to the served one; otherwise the higher rank wins (Door Works, Ponderosa, Reimer shapes) ---');
    {
      const filler = `<p>${'We repair and install doors and heaters for homeowners. '.repeat(70)}</p>`;
      const page = (parts: { header?: string; body?: string; footer?: string }) =>
        `<!doctype html><html><head><title>Garage doors</title></head><body>${parts.header ? `<header>${parts.header}</header>` : ''}<main><h1>Garage doors</h1>${filler}${parts.body ?? ''}</main>${parts.footer ? `<footer>${parts.footer}</footer>` : ''}</body></html>`;
      const phoneFor = async (home: string, renderedHtml: string, servedHtml: string, modelPhone: string) => {
        const r = await scan(home, renderedHtml, { business_name: 'Garage Doors', phone: modelPhone }, 'Garage doors', {
          markdown: '# Garage doors\n\nWe repair and install garage doors for homeowners across the region.\n', rawHtml: renderedHtml, served: { [home]: servedHtml },
        });
        return r.insights?.contact_public?.phone;
      };
      const tel = (n: string, label: string) => `<a href="tel:${n.replace(/\D/g, '')}">${label}</a>`;

      const doorRendered = page({ header: tel('5514446167', '(551) 444-6167') });
      const doorServed = page({ body: tel('5512396721', 'Call (551) 239-6721') });
      assert(await phoneFor('https://doorworks.com', doorRendered, doorServed, '(551) 444-6167') === '(551) 239-6721', 'Door Works: a header number the served page never writes loses to the number the served page has only in a tel: link');

      const ponderosaRendered = page({ header: tel('3607681528', '(360) 768-1528') });
      const ponderosaServed = page({ footer: 'Call us at (971) 403-0466' });
      assert(await phoneFor('https://ponderosagaragedoors.com', ponderosaRendered, ponderosaServed, '(360) 768-1528') === '(971) 403-0466', 'Ponderosa: a header number the served page never writes loses to the number in the served footer');

      const reimerRendered = page({ header: tel('5182133773', '(518) 213-3773') });
      const reimerServed = page({ header: tel('7162722371', '(716) 272-2371') });
      assert(await phoneFor('https://reimerhvac.com', reimerRendered, reimerServed, '(518) 213-3773') === '(716) 272-2371', 'Reimer: the swapped header number loses to the served header number');

      const higherRendered = page({ header: tel('5854662180', '(585) 466-2180') });
      const lowerServed = page({ body: tel('7162722371', 'Call (716) 272-2371'), footer: 'Rochester office (585) 466-2180' });
      assert(await phoneFor('https://example-hvac.com', higherRendered, lowerServed, '(585) 466-2180') === '(585) 466-2180', 'a rendered number the served page also writes keeps its higher rank over a lower ranked served number');

      const lowerRendered = page({ footer: 'Rochester office (585) 466-2180' });
      const higherServed = page({ header: tel('7162722371', '(716) 272-2371'), footer: 'Rochester office (585) 466-2180' });
      assert(await phoneFor('https://example-hvac.com', lowerRendered, higherServed, '(585) 466-2180') === '(716) 272-2371', 'a served number that ranks higher beats a lower ranked rendered number the served page also writes');

      const tieRendered = page({ header: tel('5854662180', '(585) 466-2180') });
      const tieServed = page({ header: tel('7162722371', '(716) 272-2371'), footer: 'Rochester office (585) 466-2180' });
      assert(await phoneFor('https://example-hvac.com', tieRendered, tieServed, '(585) 466-2180') === '(716) 272-2371', 'at equal rank the served number wins');
    }

    // =========================================================
    out('--- 10. addresses: one line per office, the one with a ZIP kept (vaughanandvaughan.com) ---');
    {
      const withZip = ['9595 Whitley Dr Suite 203, Indianapolis, IN 46240', '4019 Columbus Ave Suite C, Anderson, IN 46013', '14300 Clay Terrace Blvd, Suite 269, Carmel, IN 46032', '201 Main St #104, Lafayette, IN 47901'];
      const noZip = ['9595 Whitley Dr Suite 203, Indianapolis, IN', '4019 Columbus Ave Suite C, Anderson, IN', '14300 Clay Terrace Blvd Suite 269, Carmel, IN'];
      const html = `<!doctype html><html><head><title>Vaughan &amp; Vaughan</title></head><body><h1>Vaughan &amp; Vaughan</h1><p>An Indiana personal injury law firm fighting for the injured since 1913.</p>${withZip.map((a) => `<p>${a}</p>`).join('')}</body></html>`;
      const r = await scan('https://vaughanandvaughan.com', html, { business_name: 'Vaughan & Vaughan', office_addresses: [...noZip, '201 Main St #104, Lafayette, IN 47901'] }, 'Vaughan & Vaughan');
      const listed = r.insights?.contact_public?.addresses ?? [];
      assert(dedupeOfficeAddresses(listed).length === listed.length, `no office is listed twice (got ${listed.join(' ; ')})`);
      assert(listed.length === 4 && listed.every((a) => /\d{5}$/.test(a)), `the four offices are each listed once, with their ZIP (got ${listed.join(' ; ')})`);

      assert(dedupeOfficeAddresses(['9595 Whitley Dr Suite 203, Indianapolis, IN', '9595 Whitley Dr Suite 203, Indianapolis, IN 46240']).join('|') === '9595 Whitley Dr Suite 203, Indianapolis, IN 46240', 'the line with a ZIP replaces the one without, in the first line\'s place');
      assert(dedupeOfficeAddresses(['9595 Whitley Dr Suite 203, Indianapolis, IN 46240', '9595 Whitley Dr Suite 203, Indianapolis, IN']).length === 1, 'the line with a ZIP is kept when it comes first');
      assert(dedupeOfficeAddresses(['100 Main St, Springfield, IL 62701', '100 Main St, Peoria, IL 61602']).length === 2, 'the same street number in two cities is two offices');
      assert(dedupeOfficeAddresses(['100 Main St, Springfield, IL 62701', '100 Oak Ave, Springfield, IL 62701']).length === 2, 'two streets with one number in one city are two offices');
      assert(dedupeOfficeAddresses(['14300 Clay Terrace Blvd Suite 269, Carmel, IN', '14300 Clay Terrace Blvd, Suite 269, Carmel, IN 46032']).length === 1, 'a comma before the suite does not make a second office');
      assert(dedupeOfficeAddresses(['701 Howe Ave, Suite A-1, Sacramento, CA, 95825', '1100 Melody Ln, Suite 208, Roseville, CA, 95678-5203']).length === 2, 'offices written with a comma before the ZIP stay separate');

      const zipLine = '9595 Whitley Dr Suite 203, Indianapolis, IN 46240';
      const noZipLine = '9595 Whitley Dr Suite 203, Indianapolis, IN';
      assert(dedupeOfficeAddresses([zipLine, noZipLine]).join('|') === zipLine, 'a ZIP line that comes first is the line kept');
      assert(dedupeOfficeAddresses([noZipLine, zipLine]).join('|') === zipLine, 'a ZIP line that comes second replaces the line without one');
      const separate = (a: string, b: string) => dedupeOfficeAddresses([a, b]).length === 2;
      assert(separate('100 Main St, Springfield, IL', '100 Main St, Peoria, IL 61602'), 'a line without a ZIP and a line with one in another city are two offices');
      assert(separate('100 Main St, Peoria, IL 61602', '100 Main St, Springfield, IL'), 'the same, with the ZIP line first');
      assert(separate('100 Main St, Springfield, IL', '100 Main St, Peoria, IL'), 'two lines without a ZIP in different cities are two offices');
      assert(separate('100 Main St, Springfield, IL 62701', '200 Main St, Springfield, IL 62701'), 'two street numbers on one street in one ZIP are two offices');
      assert(separate('100 N Main St, Springfield, IL 62701', '100 N Oak St, Springfield, IL 62701'), 'N Main St and N Oak St are two offices');
      assert(separate('100 West Main St, Springfield, IL', '100 West Oak St, Springfield, IL 62701'), 'West Main St and West Oak St are two offices');
      assert(separate('100 Main St, Springfield, IL 62701', '100 Main Ave, Springfield, IL 62701'), 'Main St and Main Ave are two offices');
      assert(separate('500 State Road 37, Martinsville, IN 46151', '500 State Road 44, Martinsville, IN 46151'), 'State Road 37 and State Road 44 are two offices');
      assert(separate('100 US Highway 31 N, Greenwood, IN 46142', '100 US Highway 41 N, Greenwood, IN 46142'), 'US Highway 31 and US Highway 41 are two offices');
      assert(separate('100 Main St, Springfield, IL', '100 Main St, Springfield, MA 01103'), 'Springfield IL and Springfield MA are two offices');
      assert(separate('100 Main St, Kansas City, MO', '100 Main St, Kansas City, KS 66101'), 'Kansas City MO and Kansas City KS are two offices');
      assert(separate('100 Main St, Salt Lake City, UT', '100 Main St, Oklahoma City, OK 73102'), 'Salt Lake City and Oklahoma City are two offices');
      assert(separate('100 Main St, Fort Wayne, IN', '100 Main St, Wayne, NJ 07470'), 'Fort Wayne and Wayne are two offices');
      assert(separate('100 Broadway, New York, NY', '100 Broadway, York, PA 17401'), 'New York and York are two offices');
      assert(separate('500 Orange Ave, Orange, CA', '500 Orange Ave, Anaheim, CA 92805'), 'a city that is also a word of the street does not make a match');
      const same = (a: string, b: string) => dedupeOfficeAddresses([a, b]).length === 1;
      assert(same('100 Main Street, Springfield, IL 62701', '100 Main St, Springfield, IL 62701'), 'Street and St are one street');
      assert(same('100 North Main Avenue, Springfield, IL', '100 N Main Ave, Springfield, IL 62701'), 'North and N, Avenue and Ave are the same');
      assert(same('100 Main St Suite 200, Springfield, IL 62701', '100 Main St, Springfield, IL 62701'), 'a suite only on one line is the same office');
      assert(same('605 S Palm Ave Titusville, FL 32796', '605 S Palm Ave, Titusville, FL'), 'a missing comma before the city is the same office');
      assert(same('100 Broadway Suite 200, New York, NY 10001', '100 Broadway, New York, NY 10001'), 'a suite on a street with no suffix is the same office');
      assert(separate('100 W St Charles Rd, Springfield, IL 62701', '100 W St Louis Rd, Springfield, IL 62701'), 'two streets that both start with St are two offices');
      const vaughan = ['9595 Whitley Dr Suite 203, Indianapolis, IN', '201 Main St #104, Lafayette, IN', '4019 Columbus Ave Suite C, Anderson, IN', '125 E Charles St Suite 116, Muncie, IN', '14300 Clay Terrace Blvd Suite 269, Carmel, IN', '20 NW 3rd St, Suite 960, Evansville, IN', '515 N Washington St, Kokomo, IN',
        '9595 Whitley Dr Suite 203, Indianapolis, IN 46240', '201 Main St #104, Lafayette, IN 47901', '4019 Columbus Ave Suite C, Anderson, IN 46013', '125 E Charles St Suite 116, Muncie, IN 47305', '14300 Clay Terrace Blvd, Suite 269, Carmel, IN 46032', '20 NW 3rd St, Suite 960, Evansville, IN 47708', '515 N Washington St, Kokomo, IN 46901'];
      const vOut = dedupeOfficeAddresses(vaughan);
      assert(vOut.length === 7 && vOut.every((a) => /\d{5}$/.test(a)), `the seven Vaughan offices come out as seven, each with a ZIP (got ${vOut.length})`);

      assert(same('2575 Broadway St, Cheektowaga, NY 14227', '2575 Broadway, Cheektowaga, NY, 14227'), 'Reimer: Broadway St and Broadway in one ZIP are one office');
      assert(same('73 State Street Rochester, NY 14614', '73 State Street, Rochester, NY 14614'), 'a street named State, written with no comma before the city, is one office');
      assert(dedupeOfficeAddresses(['2575 Broadway, Cheektowaga, NY, 14227', '2575 Broadway St, Cheektowaga, NY 14227']).length === 1, 'Reimer: the same, in the other order');
      assert(same('100 Broadway, New York, NY', '100 Broadway St, New York, NY 10001'), 'a line without a suffix and one with it, one without a ZIP, in one city is one office');
      assert(separate('100 Broadway, Springfield, IL 62701', '100 Broadway St, Springfield, IL 62702'), 'a line with no suffix and one with it in different ZIPs are two offices');
      assert(separate('100 Broadway, Springfield, IL', '100 Broadway St, Peoria, IL 61602'), 'a line with no suffix and one with it in different cities are two offices');
      assert(same('100 Main Way, Springfield, IL 62701', '100 Main, Springfield, IL 62701') && same('100 Main Way, Springfield, IL 62701', '100 Main Wy, Springfield, IL 62701'), 'Way, Wy and no suffix are one street');
      assert(same('100 2nd St, Springfield, IL 62701', '100 Second Street, Springfield, IL 62701') && same('100 1st Ave, Springfield, IL 62701', '100 First Avenue, Springfield, IL 62701'), '2nd and Second, 1st and First are one street');
      assert(separate('100 21st St, Springfield, IL 62701', '100 1st St, Springfield, IL 62701'), '21st and 1st are two streets');
      assert(same('176 US-206, Hillsborough, NJ 08844', '176 US Highway 206, Hillsborough, NJ 08844'), 'US-206 and US Highway 206 are one street');
      assert(same('176 US-206, Hillsborough, NJ 08844', '176 US-206 Hillsborough, NJ 08844') && same('176 US-206 Hillsborough, NJ 08844', '176 US-206, Hillsborough, NJ 08844'), 'a street with no suffix, written with and without a comma before the city, is one office');
      assert(separate('176 US-206 Hillsborough, NJ 08844', '176 US-206, Somerville, NJ 08876') && separate('176 US-206 Hillsborough, NJ 08844', '176 US-206, Hillsborough, NJ 08845') && separate('176 US-206 Hillsborough, NJ', '176 US-206, Hillsborough, NJ 08844'), 'a different city, a different ZIP, or no ZIP on the no-comma line is not that merge');
      const doorWorks = dedupeOfficeAddresses(['355 W Summit Street, Bridgewater NJ 08807', '10 Bushes Lane, Elmwood Park, NJ 07407', '176 US-206, Hillsborough, NJ 08844', '176 US-206 Hillsborough, NJ 08844']);
      assert(doorWorks.length === 3 && doorWorks[2] === '176 US-206, Hillsborough, NJ 08844', `Door Works: the model's four lines are three offices (got ${doorWorks.length})`);
      assert(same('100 US Highway 31 N, Greenwood, IN 46142', '100 US-31 N, Greenwood, IN 46142'), 'US Highway 31 N and US-31 N are one street');
      assert(same('100 N Central Expy, Dallas, TX 75201', '100 N Central Expressway, Dallas, TX 75201'), 'Expy and Expressway are one street');
      assert(same('100 Mt Pleasant Rd, Springfield, IL 62701', '100 Mount Pleasant Road, Springfield, IL 62701'), 'Mt and Mount are one word');
      assert(same('100 Main St, Mt Vernon, OH', '100 Main St, Mount Vernon, OH 43050'), 'Mt Vernon and Mount Vernon are one city');
      assert(separate('100 Main St N, Springfield, IL 62701', '100 Main St S, Springfield, IL 62701'), 'Main St N and Main St S are two offices');
      assert(separate('100 US Highway 31 N, Greenwood, IN 46142', '100 US Highway 31 S, Greenwood, IN 46142'), 'US Highway 31 N and S are two offices');
      assert(separate('200 Park Ave, New York, NY 10166', '200 Park Ave S, New York, NY 10166'), 'a line with a trailing directional and one without are two offices');
      assert(separate('100 Main St, Springfield, IL 62701', '100 Main St Ext, Springfield, IL 62701'), 'Main St and Main St Ext are two offices');
      assert(separate('100 Main St, Springfield, IL 62701', '100 Main Ave, Springfield, IL 62701') && separate('100 Main Way, Springfield, IL 62701', '100 Main Ave, Springfield, IL 62701'), 'two different suffixes are two offices');
      assert(separate('100 St Louis Ave, Springfield, IL 62701', '100 St Paul Ave, Springfield, IL 62701') && separate('100 N St Louis, Springfield, IL 62701', '100 N St Paul, Springfield, IL 62701'), 'St Louis and St Paul are two streets');
      assert(separate('100 Main St, Springfield, IL 62701', '100 Main St, Springfield, IL 62702'), 'one street and city in two ZIPs is two offices');
      assert(same('100 Main St, Springfield, IL 62701-1234', '100 Main St, Springfield, IL 62701'), 'a ZIP+4 and its plain ZIP are one ZIP');
      assert(separate('100 Main St, Springfield, IL 62701-1234', '100 Main St, Springfield, IL 62701-5678') === false, 'two ZIP+4 in one ZIP are one office');
      assert(dedupeOfficeAddresses(['100 Main St, Springfield, IL', '100 Main Street, Springfield, IL']).join('|') === '100 Main St, Springfield, IL', 'of two lines without a ZIP the first is kept');
      assert(same('100 Broadway #5, New York, NY 10001', '100 Broadway, New York, NY 10001'), 'a # unit on a street with no suffix is the same office');
      assert(same('100 Broadway#5, New York, NY 10001', '100 Broadway Suite 5, New York, NY 10001'), 'a glued #5 is a unit');
      assert(same('100 Main St, Building B, Springfield, IL', '100 Main St, Springfield, IL 62701'), 'a unit line between street and city does not hide the city');
      assert(same('100A Main St, Springfield, IL 62701', '100A Main Street, Springfield, IL'), 'a street number with a letter is read as one number');
      assert(separate('100A Main St, Springfield, IL 62701', '100B Main St, Springfield, IL 62701') && separate('100A Main St, Springfield, IL 62701', '100 Main St, Springfield, IL 62701'), 'a letter after the street number is part of the number');
      assert(separate('100 Main St Springfield', '100 Main St Peoria'), 'two lines whose cities cannot be read are two offices');
      assert(separate('100, Springfield, IL 62701', '100 Suite 5, Springfield, IL 62701'), 'lines with no street name are never merged');
    }

    // =========================================================
    out('--- 11. fonts: next/font fallback faces are the real family, once (sargonlawgroup.com) ---');
    {
      assert(realFontFamily('__DM_Sans_3b8f2a') === 'DM Sans' && realFontFamily('__Yeseva_One_a1b2c3d4') === 'Yeseva One', 'a hashed next/font family name is read back to the real family');
      assert(realFontFamily('__DM_Sans_Fallback_3b8f2a') === 'DM Sans Fallback', 'a hashed fallback face is read back to its own name');
      assert(realFontFamily('Open Sans') === 'Open Sans' && realFontFamily('Fallback') === 'Fallback' && realFontFamily('Font Fallback') === 'Font Fallback', 'other names are left alone');
      assert(fallbackFaceFamily('DM Sans Fallback') === 'DM Sans' && fallbackFaceFamily('dm sans fallback') === 'dm sans' && fallbackFaceFamily(realFontFamily('__DM_Sans_Fallback_3b8f2a')) === 'DM Sans', 'a fallback face names the family it stands in for');
      assert(fallbackFaceFamily('Open Sans') === undefined && fallbackFaceFamily('Cabin Sketch') === undefined && fallbackFaceFamily('Alegreya SC') === undefined && fallbackFaceFamily('Fallback') === undefined, 'a name that does not end in " Fallback" has no such family');
      assert(realFontFamily('Open_Sans_bad') === 'Open Sans bad' && realFontFamily('__Open_Sans_ab12cd') === 'Open Sans', 'a hash is six or more hex digits');
      const faces = (order: 'fallback-first' | 'real-first') => {
        const fb = '@font-face{font-family:\'DM Sans Fallback\';src:local(\'Arial\');font-weight:400 500;size-adjust:103.41%}@font-face{font-family:\'DM Sans Fallback\';src:local(\'Arial Bold\');font-weight:700;size-adjust:101.93%}@font-face{font-family:\'Yeseva One Fallback\';src:local(\'Georgia\');size-adjust:100.07%}';
        const real = '@font-face{font-family:\'DM Sans\';font-weight:400 700;src:url(/dm-sans-variable-latin.woff2) format(\'woff2\')}@font-face{font-family:\'Yeseva One\';font-weight:400;src:url(/yeseva-one-regular-latin.woff2) format(\'woff2\')}';
        return `<!doctype html><html><head><title>Sargon Law Group</title><style>${order === 'fallback-first' ? fb + real : real + fb}</style></head><body><h1>Sargon Law Group</h1><p>Sargon Law Group helps injured people in Southern California recover.</p></body></html>`;
      };
      for (const order of ['fallback-first', 'real-first'] as const) {
        for (const model of [[], ['DM Sans'], ['Yeseva One'], ['DM Sans', 'Yeseva One'], ['DM Sans', 'DM Sans Fallback']]) {
          const r = await scan('https://sargonlawgroup.com', faces(order), { business_name: 'Sargon Law Group', fonts: model }, 'Sargon Law Group');
          const fonts = [...(r.branding?.fonts ?? [])].sort();
          assert(fonts.join('|') === 'DM Sans|Yeseva One', `${order}, model fonts [${model.join(', ')}]: exactly DM Sans and Yeseva One, no fallback face (got ${fonts.join(' | ')})`);
        }
      }

      const odd = '<!doctype html><html><head><title>Odd Fonts</title><style>@font-face{font-family:\'Open Sans\';src:url(/a.woff2)}@font-face{font-family:\'Cabin Sketch\';src:url(/b.woff2)}@font-face{font-family:\'Alegreya SC\';src:url(/c.woff2)}@font-face{font-family:\'Libre Fallback\';src:local(\'Arial\')}@font-face{font-family:\'Font Fallback\';src:local(\'Arial\')}@font-face{font-family:\'__Inter_3b8f2a\';src:url(/d.woff2)}@font-face{font-family:\'Inter\';src:url(/e.woff2)}</style></head><body><h1>Odd Fonts</h1><p>Odd Fonts is a Texas firm with an unusual set of typefaces on its site.</p></body></html>';
      const o = await scan('https://oddfonts.example.com', odd, { business_name: 'Odd Fonts', fonts: ['Open Sans', 'Cabin Sketch', 'Alegreya SC', 'Libre Fallback', 'Font Fallback', '__Inter_3b8f2a', 'Inter'] }, 'Odd Fonts');
      const of = o.branding?.fonts ?? [];
      assert(['Open Sans', 'Cabin Sketch', 'Alegreya SC', 'Libre Fallback', 'Font Fallback', 'Inter'].every((f) => of.includes(f)), `names with no real family listed are kept (got ${of.join(' | ')})`);
      assert(new Set(of.map((f) => f.toLowerCase())).size === of.length, `a hashed name and its real family are listed once (got ${of.join(' | ')})`);
    }

    // =========================================================
    out('--- 12. phone grounding: the ways a served page writes its number ---');
    {
      const grounded = (html: string) => isGroundedPhone('(716) 272-2371', phoneEvidenceText(html));
      assert(grounded('<a href=tel:7162722371>Call</a>'), 'an unquoted href=tel: link grounds the number');
      assert(grounded('<a href=tel:+17162722371 class=btn>Call</a>'), 'an unquoted tel: link followed by another attribute grounds the number');
      assert(grounded('<a href="callto:7162722371">Call</a>'), 'a callto: link grounds the number');
      assert(grounded('<a href=callto:716-272-2371>Call</a>'), 'an unquoted callto: link grounds the number');
      assert(grounded('<noscript><p>Call (716) 272-2371</p></noscript>'), 'a number inside <noscript> grounds the number');
      assert(grounded('<p>Call 716\u2011272\u20112371</p>'), 'a non-breaking hyphen between the groups grounds the number');
      assert(grounded('<p>Call 716\u2013272\u20132371</p>'), 'an en dash between the groups grounds the number');
      assert(grounded('<p>Call 716\u2012272\u20122371</p>'), 'a figure dash between the groups grounds the number');
      assert(grounded('<p>Call (716) 272&#8209;2371</p>'), 'a numeric entity for the non-breaking hyphen grounds the number');
      assert(grounded('<p>Call 716&ndash;272&ndash;2371</p>'), 'an &ndash; entity grounds the number');
      assert(!grounded('<script>window.phone = "(716) 272-2371"</script><p>Welcome</p>'), 'a number only in a script does not ground it');
      assert(!grounded('<div data-phone="716-272-2371" data-tel="7162722371"></div><p>Welcome</p>'), 'a number only in a data attribute does not ground it');
      assert(!grounded('<noscript><img src="/px.gif"></noscript><script>var n="716-272-2371"</script><p>Welcome</p>'), 'a number in a script next to a noscript block does not ground it');
      assert(!grounded('<a href=tel:5854662180>Call</a><p>Welcome</p>'), 'a different number in an unquoted tel: link does not ground it');
      assert(!grounded('<script>var a = "<a href=tel:7162722371>x</a>"; var b = \'<a href="callto:7162722371">\';</script><p>Welcome</p>'), 'tel: and callto: text inside a script does not ground the number');
      assert(!grounded('<script>document.write(\'<noscript>(716) 272-2371</noscript>\')</script><p>Welcome</p>'), 'a noscript written by a script does not ground the number');
      assert(!grounded('<!-- <noscript>(716) 272-2371</noscript> --><!-- <a href=tel:7162722371>x</a> --><p>Welcome</p>'), 'a commented-out noscript or tel: link does not ground the number');
      assert(!grounded('<template><noscript>(716) 272-2371</noscript><a href="tel:7162722371">x</a></template><p>Welcome</p>'), 'a noscript or tel: link inside a template does not ground the number');
      assert(!grounded('<a data-href=tel:7162722371 data-x="1">x</a><a data-href="tel:7162722371">y</a><button onclick="location.href=\'tel:7162722371\'">z</button><p>Welcome</p>'), 'a data-href or onclick tel: does not ground the number');
      assert(grounded('<p>x</p><a class="b" href=tel:7162722371>x</a>'), 'a real unquoted href=tel: still grounds the number after other markup');
      assert(grounded('<script type="application/ld+json">{"telephone":"+1-716-272-2371"}</script><p>Welcome</p>'), 'a JSON-LD telephone still grounds the number');
      assert(!grounded('<noscript data-x="(716) 272-2371">Enable JavaScript</noscript><noscript><img alt="(716) 272-2371" src="/p.gif"></noscript><p>Welcome</p>'), 'a number in a noscript tag attribute or in markup inside noscript does not ground the number');
      assert(grounded('<p>Call 716&thinsp;272&thinsp;2371</p>') && grounded('<p>Call 716\u2212272\u22122371</p>') && grounded('<p>Call 716\u2014272\u20142371</p>') && grounded('<p>Call 716&middot;272&middot;2371</p>') && grounded('<p>Call 716\u00b7272\u00b72371</p>'), 'thin space, minus, em dash and middle dot separate the groups');
      assert(!grounded('<p>Call 97162722371</p>'), 'a number inside a longer run of digits does not ground the number');
      assert(!grounded('<p>Call 71627223710</p>'), 'a number followed by another digit does not ground the number');
      assert(grounded('<p>Call 1 (716) 272-2371</p>') && grounded('<p>Call +1-716-272-2371</p>'), 'a leading 1 is allowed');
    }
  } finally {
    console.log = origLog;
    setHostResolver();
    globalThis.fetch = realFetch;
  }
  console.log('[[SUITE-END]] sections=12');
  process.exit(process.exitCode ?? 0);
}

main().catch((e) => { console.log = origLog; console.error(e); process.exit(1); });
