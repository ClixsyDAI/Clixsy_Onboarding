import type { SiteIntelligenceProvider, ProviderResult } from './types';
import type { Evidence } from '../schemas';
import { getFirecrawlKey } from '../config';
import { extractColorsFromHtml, extractFontsFromHtml, fallbackFaceFamily, realFontFamily } from '../branding-extractor';
import { extractPhoneFromHtml } from '../phone-extractor';
import { fetchFirstPartyStyle, type FirstPartyReport } from '../first-party-style';
import { sanitiseBrandName, extractJsonLdName, extractSiteNames } from '../brand-name-sanitiser';
import {
  sanitiseLocations,
  passesSummaryHygiene,
  passesProseShape,
  passesServiceHygiene,
  stripHtmlTags,
} from '../extraction-sanitisers';
import {
  extractStreetAddresses,
  dedupeOfficeAddresses,
  pageHasBodyBeyond,
  buildCorpus,
  detectPlatform,
  addressSearchText,
  groundAddress,
  isDeclaredFont,
  isGroundedColor,
  isGroundedEmail,
  isGroundedLocation,
  isGroundedPhone,
  isGroundedSummary,
  isGroundedText,
  phoneEvidenceText,
  structuredAddresses,
  visibleHtmlText,
  visibleMarkdownText,
} from '../grounding';
import { cleanPageTitle, genericTitles, isRealPageUrl, keyPageTitle } from '../key-pages';
import { parse as parseHtml } from 'node-html-parser';
import { ScanError, classifyFetchFailure, classifyFirecrawlFailureBody, classifyFirecrawlHttp } from '../scan-errors';

/**
 * Pull the first sensible `<h1>` text out of an HTML document.
 *
 * Previously a greedy regex (`/<h1[^>]*>([\s\S]*?)<\/h1>/i`) — which the
 * Walk fixture broke against: the homepage's first `<h1>` was an SVG-wrapped
 * logo (text inside `<svg><foreignObject>…<h1>…</h1></foreignObject></svg>`).
 * The regex's tag-strip stripped the SVG markup but the inner text was
 * SEO-prose, not the brand label. A real parser also lets us skip H1s
 * whose textContent is empty (icon-only headings, screen-reader-hidden
 * decorative H1s) and walk to the next candidate.
 */
function extractFirstUsableH1(html: string): string | null {
  try {
    const root = parseHtml(html, { comment: false });
    const headings = root.querySelectorAll('h1');
    for (const h of headings) {
      const text = h.text.replace(/\s+/g, ' ').trim();
      if (text.length > 0) return text;
    }
    return null;
  } catch {
    return null;
  }
}

const FIRECRAWL_BASE = 'https://api.firecrawl.dev/v2';

const PRIORITY_PATTERNS = [
  '', 'about', 'about-us', 'about-our-firm',
  'services', 'practice-areas', 'what-we-do',
  'locations', 'service-area', 'offices', 'areas-we-serve',
  'contact', 'contact-us',
  'team', 'attorneys', 'our-team', 'staff',
];

/**
 * Strip markdown and raw-URL noise from a scraped paragraph before it
 * lands in business_summary / the WHAT WE FOUND panel. Handles:
 *   - `![alt](url)` markdown images           → removed entirely
 *   - `[text](url)` markdown links            → kept text, dropped url
 *   - bare http(s) URLs                       → removed
 *   - CDN tracking-pixel domains in plain text → removed
 *   - collapsed whitespace
 * S1.1: the WHAT WE FOUND panel was rendering `![](https://static.wixstatic
 * .com/…)` as raw text. Sanitise on the way in (and once more in the
 * renderer as a backstop).
 */
export function cleanProseForDisplay(input: string): string {
  // Strip HTML tags FIRST: a scraped <video><source src="…mp4"> embed must
  // go whole, before the URL rule below can chew the .mp4 out of the src
  // attribute and leave a mangled `src="` fragment behind.
  return stripHtmlTags(input)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')              // ![](url)
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')           // [text](url) -> text
    .replace(/https?:\/\/\S+/g, '')                    // bare URLs
    .replace(/\s+/g, ' ')
    .trim();
}

function extractDomain(url: string): string {
  try { return new URL(url).hostname; } catch { return url.replace(/^https?:\/\//, '').split('/')[0]; }
}

/**
 * Time limits, chosen so a whole scan ends well inside the wizard's 90 s
 * window (Wizard.tsx ANALYZE_TIMEOUT_MS). The map and the homepage scrape run
 * side by side, so the worst case is DNS check (8 s) + the 50 s homepage
 * abort + one 15 s round of priority pages = about 73 s. TOTAL_MS caps the
 * provider as a whole whatever the individual limits add up to.
 *   - map: only picks fallback pages; 8 s on Firecrawl's side, 10 s abort.
 *   - homepage scrape: markdown + HTML + screenshot + the JSON extraction, the
 *     one call that does an LLM pass. 45 s on Firecrawl's side (it returns what
 *     it captured if only the JSON step runs long), 50 s abort.
 *   - priority pages: plain markdown, 12 s on Firecrawl's side, 15 s abort.
 */
export const FIRECRAWL_LIMITS = {
  mapMs: 10_000,
  homepageMs: 50_000,
  pageMs: 15_000,
  totalMs: 70_000,
} as const;

export function buildMapBody(url: string): Record<string, unknown> {
  return { url, limit: 50, timeout: 8_000 };
}

export function buildHomepageScrapeBody(
  url: string,
  jsonFormat: Record<string, unknown>,
): Record<string, unknown> {
  return {
    url,
    // `links` is a format in v2 (v1 returned it unasked). `onlyMainContent:
    // false` keeps <head> and inline <style> for the branding extractor and
    // the footer/header for contact details the JSON pass reads.
    formats: ['markdown', 'rawHtml', 'links', 'screenshot', jsonFormat],
    onlyMainContent: false,
    timeout: 45_000,
    timeoutBehavior: 'return-partial',
  };
}

export function buildPageScrapeBody(url: string): Record<string, unknown> {
  return { url, formats: ['markdown'], onlyMainContent: true, timeout: 12_000 };
}

/** v2 map `links` are objects ({ url, title, description }); v1 returned strings. */
export function parseMapTitles(links: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!Array.isArray(links)) return out;
  for (const l of links) {
    const { url, title } = (l ?? {}) as { url?: unknown; title?: unknown };
    if (typeof url === 'string' && typeof title === 'string' && title.trim()) out.set(url, title);
  }
  return out;
}

export function parseMapLinks(links: unknown): string[] {
  if (!Array.isArray(links)) return [];
  const out: string[] = [];
  for (const l of links) {
    if (typeof l === 'string') out.push(l);
    else if (l && typeof (l as { url?: unknown }).url === 'string') out.push((l as { url: string }).url);
  }
  return out;
}

async function firecrawlFetch(
  endpoint: string,
  body: Record<string, unknown>,
  timeoutMs: number,
  host?: string,
): Promise<unknown> {
  const key = getFirecrawlKey();
  const label = `POST /v2${endpoint}`;
  let res: Response;
  try {
    res = await fetch(`${FIRECRAWL_BASE}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw classifyFetchFailure(label, err, host);
  }
  let text: string;
  try {
    text = await res.text();
  } catch (err) {
    throw classifyFetchFailure(label, err, host);
  }
  if (!res.ok) throw classifyFirecrawlHttp(label, res.status, text, host);
  try {
    return JSON.parse(text);
  } catch {
    throw new ScanError('scanner_unavailable', `Firecrawl ${label} -> HTTP ${res.status} but the body was not JSON`, host);
  }
}

/** The main address leads the list; every other office follows once, in the order the page gave them. */
function addressesMainFirst(main: string | undefined, offices: string[]): string[] {
  const norm = (a: string) => a.replace(/\s+/g, ' ').trim().toLowerCase();
  const key = (a: string) => `${a.match(/\d+/)?.[0]}|${a.match(/(\d{5})(?:-\d{4})?\s*$/)?.[1]}`;
  const first = main ? offices.find((o) => norm(o).startsWith(norm(main)) || norm(main).startsWith(norm(o)) || key(o) === key(main)) ?? main : undefined;
  return first ? [first, ...offices.filter((o) => o !== first)] : offices;
}

const bareHost = (h: string) => h.toLowerCase().replace(/^www\./, '');

/** One key per page: host (without www) plus path, ignoring scheme, trailing slashes, query and fragment. */
function pageKey(url: string): string {
  try {
    const u = new URL(url);
    return `${bareHost(u.hostname)}${u.pathname.replace(/\/+$/, '').toLowerCase()}`;
  } catch { return url; }
}

function prioritizeUrls(urls: string[], baseUrl: string): string[] {
  const domain = bareHost(extractDomain(baseUrl));
  const scored: { url: string; score: number }[] = [];
  const seen = new Set<string>();
  for (const url of urls) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      if (parsed.username || parsed.password) continue;
      if (bareHost(parsed.hostname) !== domain) continue;
      if (!isRealPageUrl(url)) continue;
      const key = pageKey(url);
      if (seen.has(key)) continue;
      seen.add(key);
      const path = parsed.pathname.toLowerCase().replace(/\/$/, '');
      let score = 100;
      for (let i = 0; i < PRIORITY_PATTERNS.length; i++) {
        const pattern = PRIORITY_PATTERNS[i];
        if (pattern === '' && path === '') { score = 0; break; }
        if (pattern && path.includes(pattern)) { score = i; break; }
      }
      scored.push({ url, score });
    } catch { /* skip */ }
  }
  scored.sort((a, b) => a.score - b.score);
  return scored.slice(0, 12).map(s => s.url);
}

// =============================================
// Parse structured data from markdown content
// =============================================
function parseMarkdownForInsights(
  allContent: string,
  pageTitle: string,
  websiteUrl: string,
) {
  const services: { name: string; confidence: number; evidence: Evidence[] }[] = [];
  const locations: { name: string; type: 'city' | 'state' | 'region' | 'country'; confidence: number; evidence: Evidence[] }[] = [];
  let phone: string | undefined;
  let email: string | undefined;
  let address: string | undefined;
  let businessSummary: string | undefined;

  // Extract phone numbers (US format)
  const phoneMatches = visibleMarkdownText(allContent).match(/(?<!\d)(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}(?!\d)/g);
  if (phoneMatches) phone = phoneMatches[0];

  // Extract email
  const emailMatch = allContent.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
  if (emailMatch) email = emailMatch[0];

  // Extract address patterns (number + street + city/state)
  const addressMatch = allContent.match(/\d{1,5} +[\w ]+(?:St|Ave|Blvd|Dr|Rd|Way|Ln|Ct|Pl|Pkwy|Hwy)[\w ,]+(?:WA|CA|TX|NY|FL|IL|OH|PA|GA|NC|MI|NJ|VA|AZ|MA|TN|IN|MO|MD|WI|CO|MN|SC|AL|LA|KY|OR|OK|CT|UT|IA|NV|AR|MS|KS|NM|NE|HI|WV|ID|ME|NH|RI|MT|DE|SD|ND|AK|VT|WY|DC) +\d{5}/i);
  if (addressMatch) address = addressMatch[0].trim();

  // Extract services from headings and list items
  // Look for patterns like "## Services", "### Our Services", "Practice Areas"
  const serviceHeaders = allContent.match(/#{1,3}\s*(?:our\s+)?(?:services|practice\s*areas|what\s+we\s+(?:do|offer)|specialties|expertise)[^\n]*/gi) || [];

  // Get list items after service headers
  const serviceBlockMatch = allContent.match(/(?:services|practice\s*areas|what\s+we\s+(?:do|offer))[\s\S]*?(?=\n#{1,3}\s|\n\n\n|$)/gi);
  if (serviceBlockMatch) {
    for (const block of serviceBlockMatch) {
      // Extract bullet points and linked items
      const items = block.match(/(?:^|\n)\s*[-*]\s*\[?([^\]\n]+)\]?/g) || [];
      for (const item of items) {
        const cleaned = item.replace(/^\s*[-*]\s*\[?/, '').replace(/\].*$/, '').trim();
        if (cleaned.length > 2 && cleaned.length < 80 && !cleaned.match(/^(services|our|the|and|more|learn|read|view|see|contact|call|get)/i)) {
          services.push({
            name: cleaned,
            confidence: 0.75,
            evidence: [{ source_url: websiteUrl, excerpt: `Service found in page content` }],
          });
        }
      }
    }
  }

  // Also look for services in navigation-style links: [Service Name](/services/...)
  const navServices = allContent.match(/\[([^\]]+)\]\(\/(?:services|practice-areas)[^)]*\)/gi) || [];
  for (const match of navServices) {
    const name = match.match(/\[([^\]]+)\]/)?.[1]?.trim();
    if (name && name.length > 2 && name.length < 80 && !services.some(s => s.name.toLowerCase() === name.toLowerCase())) {
      services.push({
        name,
        confidence: 0.80,
        evidence: [{ source_url: websiteUrl, excerpt: `Linked as service in site navigation` }],
      });
    }
  }

  // Extract locations from content
  // Look for "serving [city]", "located in [city]", or city names near state abbreviations
  const locationPatterns = allContent.match(/(?:serving|located\s+in|based\s+in|offices?\s+in|service\s+area[s]?\s*:?\s*)\s*([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*(?:,\s*[A-Z]{2})?)/gi) || [];
  for (const match of locationPatterns) {
    const city = match.replace(/^(?:serving|located\s+in|based\s+in|offices?\s+in|service\s+area[s]?\s*:?\s*)\s*/i, '').trim();
    if (city.length > 2 && !locations.some(l => l.name.toLowerCase() === city.toLowerCase())) {
      locations.push({
        name: city,
        type: 'city',
        confidence: 0.75,
        evidence: [{ source_url: websiteUrl, excerpt: `Location mentioned in content: "${match.trim().slice(0, 80)}"` }],
      });
    }
  }

  // Extract from page title: "Business Name in City, State" or "City Service Provider"
  const titleLocationMatch = pageTitle.match(/in\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*(?:,\s*[A-Z]{2})?)/i);
  if (titleLocationMatch) {
    const city = titleLocationMatch[1].trim();
    if (!locations.some(l => l.name.toLowerCase() === city.toLowerCase())) {
      locations.push({
        name: city,
        type: 'city',
        confidence: 0.85,
        evidence: [{ source_url: websiteUrl, excerpt: `City mentioned in page title` }],
      });
    }
  }

  // Try to build a summary from the first meaningful paragraph.
  // S1.1: previous version stripped `[text](url)` link syntax but left raw
  // `![](image-url)` image markdown intact, which then leaked through to
  // the "WHAT WE FOUND" panel as e.g. `![](https://static.wixstatic.com/…)`.
  // Reject paragraphs that are essentially URL/image salads, and strip any
  // remaining markdown image / raw URL noise from what's left.
  //
  // p4-1b: two further fixes from the the4x4store.co.za scan, where a
  // Shopify product-grid badge strip ("\- \| / Save up to % Save % …
  // Sold out In stock") shipped as the business description:
  //   1. The badge strip arrives as ESCAPED markdown — the leading
  //      backslash defeated every startsWith() check below. Unescape
  //      before the structural checks.
  //   2. Taking paragraphs[0] meant one junk paragraph ended the search.
  //      Iterate until a candidate passes prose shape; a page whose
  //      first paragraph is page furniture still yields its real intro.
  const paragraphs = allContent.split('\n\n');
  for (const raw of paragraphs) {
    const unescaped = raw.replace(/\\([\\`*_{}[\]()#+\-.!|])/g, '$1').trim();
    if (unescaped.length < 50 || unescaped.length > 500) continue;
    if (
      unescaped.startsWith('#') || unescaped.startsWith('[') ||
      unescaped.startsWith('|') || unescaped.startsWith('!') ||
      /^\s*[-*]/.test(unescaped) ||
      /^(?:!?\[[^\]]*\]\([^)]+\)\s*)+$/.test(unescaped) // image+link salad
    ) {
      continue;
    }
    let candidate = cleanProseForDisplay(unescaped);
    if (candidate.length > 300) {
      candidate = candidate.slice(0, 297) + '...';
    }
    // Too little real prose after cleaning, or badge/nav shape — try
    // the next paragraph rather than ship a stub.
    if (candidate.replace(/\s/g, '').length < 30) continue;
    if (!passesProseShape(candidate) || !passesSummaryHygiene(candidate)) continue;
    businessSummary = candidate;
    break;
  }

  return { services, locations, phone, email, address, businessSummary };
}

/**
 * The number the homepage itself gives: written in its text, else in a tel: link.
 * Numbers found only on other pages come after this.
 */
function homepagePhone(markdown: string): string | undefined {
  const written = visibleMarkdownText(markdown).match(/(?<!\d)(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}(?!\d)/)?.[0];
  if (written) return written;
  const digits = markdown.match(/tel:\s*([+()\d\s.%-]{10,20})/i)?.[1]?.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return digits?.length === 10 ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` : undefined;
}

/** The site's own description of itself: scrape metadata first, then the page's meta and og:description tags. */
function siteDescriptions(html: string, fromMetadata: readonly string[]): string[] {
  const found = [...fromMetadata];
  try {
    const root = parseHtml(html);
    for (const sel of ['meta[name="description"]', 'meta[property="og:description"]']) {
      const content = root.querySelector(sel)?.getAttribute('content');
      if (content) found.push(content);
    }
  } catch { /* unparseable HTML: metadata alone */ }
  return found;
}

// =============================================
// Main provider
// =============================================
export class FirecrawlProvider implements SiteIntelligenceProvider {
  name = 'firecrawl';

  async run(websiteUrl: string): Promise<ProviderResult> {
    const evidence: Evidence[] = [];
    let brandName: string | undefined;
    // Stage 10 / Fix 1: capture every signal the sanitiser could use as
    // a fallback when the primary brand_name comes back meta-title-shaped.
    let ogSiteName: string | undefined;
    let firstH1: string | undefined;
    let businessSummary: string | undefined;
    let screenshotUrl: string | undefined;
    let logoUrl: string | undefined;
    const colors: string[] = [];
    const fonts: string[] = [];
    let services: { name: string; confidence: number; evidence: Evidence[] }[] = [];
    let locations: { name: string; type: 'city' | 'state' | 'region' | 'country'; confidence: number; evidence: Evidence[] }[] = [];
    const socialLinks: { platform: string; url: string }[] = [];
    const keyPages: { url: string; title: string; reason: string }[] = [];
    let phone: string | undefined;
    let email: string | undefined;
    let address: string | undefined;
    let officeAddresses: string[] = [];

    const host = extractDomain(websiteUrl);
    const startedAt = Date.now();
    const remainingMs = () => Math.max(1_000, FIRECRAWL_LIMITS.totalMs - (Date.now() - startedAt));

    // Step 1: Map the site to discover fallback pages. Runs alongside the
    // homepage scrape (it only matters for step 4); a failure here is not
    // fatal, the homepage scrape reports the real cause if the scanner is down.
    let urlsToScrape: string[] = [websiteUrl];
    let mapTitles = new Map<string, string>();
    const mapDone = firecrawlFetch('/map', buildMapBody(websiteUrl), FIRECRAWL_LIMITS.mapMs, host)
      .then((raw) => {
        const links = parseMapLinks((raw as { links?: unknown }).links);
        mapTitles = parseMapTitles((raw as { links?: unknown }).links);
        if (links.length) {
          urlsToScrape = prioritizeUrls(links, websiteUrl);
          console.log(`[Firecrawl] /map found ${links.length} URLs, selected ${urlsToScrape.length}`);
        }
      })
      .catch((err) => {
        console.warn('[Firecrawl] /map failed:', err instanceof ScanError ? err.staffDetail : err);
      });

    // Step 2: Scrape homepage for markdown + screenshot + metadata + JSON extraction
    let homepageMarkdown = '';
    let homepageHtml = '';
    let pageTitle = '';
    let metaText = '';
    const metaDescriptions: string[] = [];
    let homepageJson: Record<string, unknown> | undefined;
    try {
      // One combined call: markdown, rawHtml, links, screenshot and the JSON
      // extraction. `onlyMainContent: false` is required so we keep <head>
      // (theme-color meta, Google/Bunny Fonts <link>s) and inline <style>
      // blocks intact for the deterministic branding extractor.
      const scrapeResult = await firecrawlFetch(
        '/scrape',
        buildHomepageScrapeBody(websiteUrl, jsonFormat()),
        Math.min(FIRECRAWL_LIMITS.homepageMs, remainingMs()),
        host,
      ) as { success?: boolean; data?: Record<string, unknown> };

      console.log(`[Firecrawl] /scrape homepage success=${scrapeResult.success}`);

      if (scrapeResult.success === false) {
        throw classifyFirecrawlFailureBody('POST /v2/scrape', scrapeResult, host);
      }

      if (scrapeResult.data) {
        const d = scrapeResult.data;
        if (d.json && typeof d.json === 'object' && !Array.isArray(d.json)) {
          homepageJson = d.json as Record<string, unknown>;
        }

        if (d.screenshot && typeof d.screenshot === 'string') screenshotUrl = d.screenshot;
        if (d.markdown && typeof d.markdown === 'string') homepageMarkdown = d.markdown;
        if (d.rawHtml && typeof d.rawHtml === 'string') homepageHtml = d.rawHtml;
        // Firecrawl sometimes returns `html` (cleaned) instead of/in addition
        // to `rawHtml` depending on plan. Take whichever's longer.
        if (d.html && typeof d.html === 'string' && d.html.length > homepageHtml.length) {
          homepageHtml = d.html;
        }

        const metadata = d.metadata as Record<string, unknown> | undefined;
        if (metadata) {
          for (const key of ['description', 'ogDescription']) {
            for (const v of [metadata[key]].flat()) if (typeof v === 'string') metaDescriptions.push(v);
          }
          metaText = Object.values(metadata)
            .flatMap((v) => (Array.isArray(v) ? v : [v]))
            .filter((v): v is string => typeof v === 'string')
            .join('\n');
          // v2 metadata fields can be a string or an array of strings.
          if (Array.isArray(metadata.title) && typeof metadata.title[0] === 'string') {
            metadata.title = metadata.title[0];
          }
          if (metadata.title && typeof metadata.title === 'string') {
            pageTitle = metadata.title;
          }
          if (metadata.ogImage && typeof metadata.ogImage === 'string') logoUrl = metadata.ogImage;
          if (metadata.sourceURL && typeof metadata.sourceURL === 'string') {
            keyPages.push({ url: metadata.sourceURL, title: cleanPageTitle(pageTitle) ?? 'Homepage', reason: 'Homepage' });
          }
          // Stage 10 / Fix 1: og:site_name is the meta tag operators
          // actually populate with the short brand label (vs <title>
          // which they fill with SEO copy). Firecrawl flattens og: tags
          // into ogSiteName / og:site_name / ogsitename depending on
          // plan; check all three.
          for (const k of ['ogSiteName', 'og:site_name', 'ogsitename']) {
            const v = metadata[k];
            if (typeof v === 'string' && v.trim().length > 0) {
              ogSiteName = v.trim();
              break;
            }
          }
        }

        // Stage 10 / Fix 1: pull the first <h1> from the homepage HTML
        // as another sanitiser candidate. Brand is occasionally the H1
        // when the title tag is SEO-prose ("Welcome to ACME Plumbing").
        if (homepageHtml && !firstH1) {
          const candidate = extractFirstUsableH1(homepageHtml);
          if (candidate) firstH1 = candidate;
        }

        // Social links
        const links = d.links as string[] | undefined;
        if (Array.isArray(links)) {
          for (const link of links) {
            if (typeof link !== 'string') continue;
            const lower = link.toLowerCase();
            if (lower.includes('facebook.com')) socialLinks.push({ platform: 'Facebook', url: link });
            else if (lower.includes('twitter.com') || lower.includes('x.com')) socialLinks.push({ platform: 'X/Twitter', url: link });
            else if (lower.includes('linkedin.com')) socialLinks.push({ platform: 'LinkedIn', url: link });
            else if (lower.includes('instagram.com')) socialLinks.push({ platform: 'Instagram', url: link });
            else if (lower.includes('youtube.com')) socialLinks.push({ platform: 'YouTube', url: link });
            else if (lower.includes('yelp.com')) socialLinks.push({ platform: 'Yelp', url: link });
          }
        }
      }
    } catch (err) {
      // The homepage is the one call the scan cannot do without. Say why it
      // failed (scanner down, account, site unreachable, timeout) instead of
      // returning an empty result for the caller to misread as "no content".
      const scanErr = classifyFetchFailure('POST /v2/scrape', err, host);
      console.error(
        `[Firecrawl] /scrape homepage failed (${scanErr.cls}): ${scanErr.staffDetail}`,
      );
      throw scanErr;
    }

    // Step 3: structured extraction. v2 has no wildcard /extract; the same
    // prompt and schema ride on the homepage scrape above as a `json` format.
    function jsonFormat(): Record<string, unknown> {
      return {
        type: 'json',
        // Stage 10 / Fix 1: brand_name guidance. Previous prompt
        // (`Extract … the business name, …`) consistently returned the
        // meta-title sentence ("BelRed Heating, Cooling, Plumbing &
        // Electrical Services in Seattle, WA") instead of the short
        // brand label. Three real-world fixtures the operator hit:
        //   goarco.com         → "HVAC, Plumbing & Electrical Services in Ohio"
        //   belred.com         → "BelRed Heating, … in Seattle, WA"
        //   goodguysinjurylaw  → "Utah Personal Injury Attorney"
        //
        // This longer prompt anchors the LLM on logo / footer / About-page
        // signals + explicit anti-patterns. The post-process sanitiser in
        // brand-name-sanitiser.ts is the belt + braces — if the LLM still
        // returns junk, the sanitiser falls through to og:site_name →
        // title segments → H1 → domain.
        prompt: `Extract structured business information from this website.

For business_name: extract ONLY the short brand name as it appears in
the site logo, footer copyright, or the About page header. The brand
name is the company's identity — typically 1-4 words — NOT a
description of what they sell.

Do NOT use the page <title> tag, the meta title, or the H1 heading as
the brand name. Those are usually SEO copy that combines services and
geography.

Examples of CORRECT brand_name extraction:
  Page title: "Acme Heating, Cooling & Plumbing Services in Springfield"
  → brand_name: "Acme"
  Page title: "Personal Injury Attorney - Smith & Jones Law"
  → brand_name: "Smith & Jones Law"
  Page title: "HVAC, Plumbing & Electrical Services"
  → brand_name: whatever the logo or footer copyright says

Only return values that are written on the page. If the page does not
state a business name, phone, email, address, service or location, leave
that field empty. Never invent or guess a value, and never copy the
examples above.

If you cannot find a short brand label in the logo or footer, return
the shortest non-meta-title candidate you can find. Never return a
string longer than 40 characters or one that contains commas separating
service categories.

For business_summary (Stage 11 / Fix 3): write a 1-2 sentence factual
summary of what this business does. Use the homepage hero, About page,
or services page as primary sources. Do NOT use footer text, terms of
service, privacy policy, marketing-consent checkboxes, or compliance
disclaimers as source material. Never include phrases like "by
checking this box", "consent to receive", "marketing and promotional",
"opt out", "data rates apply", "privacy policy", "terms of service".
Never use a client review or testimonial (a customer speaking in the
first person) as the summary. If you can't find a clean summary in
those primary sources, return an empty string.

For locations_cities (Stage 11 / Fix 3): return geographic locations
ONLY. Each entry must be a city, region, county, state, or country
name. Reject sentence fragments with prepositions ("the Pacific
Northwest for"), partial sentences, and any candidate containing "and
pay", "required to", "taxes", "compliance", "license", or other
business-license boilerplate. Each location is 1-4 words. If the only
candidates are fragments, return an empty array — better empty than
junk.

For primary_services / secondary_services (p4-1b): list what the
business DOES or SELLS as 1-5 word noun phrases. If the site is an
online store, these are its main product categories. NEVER include
promotional text, sale badges, discount percentages, prices, or stock
labels ("Save up to", "Sale", "Sold out", "In stock") — those are page
furniture, not services. The same applies to business_summary:
promotional sale badges and product-card labels are NOT a business
summary.

Also include: phone, email, address, brand_colors, fonts, and
cms_platform per the schema.`,
        // p4-1b: per-field guidance lives on the schema properties too
        // (Firecrawl feeds property descriptions to its extraction LLM).
        // Belt + braces with the prompt above: the prompt carries the
        // worked examples, the descriptions carry the per-field rules —
        // what the field MEANS, WHERE to look, and what's PLAUSIBLE.
        schema: {
          type: 'object',
          properties: {
            business_name: {
              type: 'string',
              description:
                'The short brand name (1-4 words) exactly as it appears in the site logo, footer copyright, or About page header. NEVER the page title, meta title, or H1 — those are SEO copy.',
            },
            business_summary: {
              type: 'string',
              description:
                'A 1-2 sentence factual prose summary of what this business does, sourced from the homepage hero, About page, or services page. NEVER from promo/sale badges, discount or stock labels ("Save up to", "Sold out", "In stock"), prices, footer text, terms of service, or consent text. Empty string if no clean summary exists.',
            },
            primary_services: {
              type: 'array',
              items: { type: 'string' },
              description:
                'The main services the business offers, at most 8 and only those the page states — or, for an online store, its main product categories. Each entry a 1-5 word noun phrase (e.g. "Personal Injury Law", "4x4 Suspension Kits"). Never prices, percentages, promo text, or stock labels.',
            },
            secondary_services: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Additional or less prominent services/product categories, same rules as primary_services.',
            },
            locations_cities: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Geographic places the business serves: city, region, county, state, or country names only, 1-4 words each. Never sentence fragments or license/compliance boilerplate.',
            },
            phone: {
              type: 'string',
              description:
                "The business's main public phone number, from the site header, contact page, or footer.",
            },
            email: {
              type: 'string',
              description:
                "The business's public contact email, from the contact page or footer.",
            },
            address: {
              type: 'string',
              description:
                "The business's physical street address, from the contact page, footer, or schema markup.",
            },
            office_addresses: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Every distinct street address of the business\'s offices or locations that the site lists, one full address per entry (street, city, state, ZIP), at most 20. Only addresses written on the site. Empty when the site lists none.',
            },
            brand_colors: {
              type: 'array',
              items: { type: 'string' },
              description: 'Primary brand colors as hex codes.',
            },
            fonts: {
              type: 'array',
              items: { type: 'string' },
              description: 'Font family names the site uses.',
            },
            cms_platform: {
              type: 'string',
              description:
                'The CMS or platform the site runs on (e.g. WordPress, Shopify), if detectable.',
            },
          },
          required: ['business_name'],
        },
      };
    }

    const pageVisibleText = [
      visibleMarkdownText(homepageMarkdown),
      visibleHtmlText(homepageHtml),
      visibleMarkdownText(pageTitle),
      visibleMarkdownText(metaText),
    ].join('\n');

    const siteAddresses = structuredAddresses(homepageHtml);
    const addressParts = [
      { text: homepageMarkdown, markdown: true },
      { text: visibleHtmlText(homepageHtml) },
      { text: pageTitle },
      { text: metaText },
      ...siteAddresses.map((text) => ({ text })),
    ];
    const pageAddresses = [...siteAddresses, ...extractStreetAddresses(pageVisibleText)];
    let addressText = addressSearchText(addressParts);
    const firstPartyReport: FirstPartyReport = {};
    const firstPartyStyle = await fetchFirstPartyStyle(websiteUrl, Math.min(6_000, remainingMs()), firstPartyReport);
    const phonesOf = (html: string) => { try { return extractPhoneFromHtml(html).slice(0, 3).map((p) => `${p.phone}@${p.source}`).join(',') || 'none'; } catch { return 'error'; } };
    console.log(`[Firecrawl] homepage copies: markdown=${homepageMarkdown.length} rawHtml=${homepageHtml.length} phones(rawHtml)=${phonesOf(homepageHtml)} phones(markdown)=${homepagePhone(homepageMarkdown) ?? 'none'}`);
    console.log(`[Firecrawl] first-party fetch: ${firstPartyStyle ? 'ok' : 'unusable'} status=${firstPartyReport.status ?? 'none'} bytes=${firstPartyReport.bytes ?? 0} type=${firstPartyReport.contentType ?? 'none'} reason=${firstPartyReport.reason ?? 'none'} ms=${firstPartyReport.ms ?? 0} budgetLeftMs=${remainingMs()} phones(served)=${firstPartyStyle ? phonesOf(firstPartyStyle) : 'n/a'}`);
    let phoneSource = 'none';
    let phoneCorpus = [visibleMarkdownText(homepageMarkdown), ...[...homepageMarkdown.matchAll(/tel:\s*([+()\d\s.%-]{10,20})/gi)].map((m) => m[1]), phoneEvidenceText(homepageHtml), phoneEvidenceText(firstPartyStyle ?? ''), pageTitle, metaText].join('\n');

    const fontSource = firstPartyStyle ?? homepageHtml;

    try {
      console.log(`[Firecrawl] json extraction keys=${homepageJson ? Object.keys(homepageJson).join(',') : 'none'}`);

      if (homepageJson) {
        const d = homepageJson;
        const corpus = buildCorpus([homepageMarkdown, homepageHtml, pageTitle, metaText]);
        const dropped: string[] = [];
        const grounded = (field: string, ok: boolean) => {
          if (!ok) dropped.push(field);
          return ok;
        };
        if (d.business_name && typeof d.business_name === 'string' && grounded('business_name', isGroundedText(d.business_name, corpus))) brandName = d.business_name;
        if (d.business_summary && typeof d.business_summary === 'string' && grounded('business_summary', pageHasBodyBeyond(d.business_summary, visibleMarkdownText(homepageMarkdown)) && isGroundedSummary(d.business_summary, pageVisibleText))) {
          // LLM occasionally echoes markdown image/link syntax back into
          // the summary field. Same sanitisation as the fallback parser.
          // Stage 11 / Fix 3: also run the hygiene check — drop summaries
          // that are marketing-consent / terms-of-service boilerplate
          // rather than actual business descriptions. The catch-all
          // fallback at the end of run() supplies a generic line when
          // every path comes up empty.
          const cleaned = cleanProseForDisplay(d.business_summary);
          if (passesSummaryHygiene(cleaned)) businessSummary = cleaned;
        }

        // p4-1b: per-ITEM hygiene — junk entries (badge text, prices,
        // percentages) are dropped individually; the rest of the scan
        // is untouched, so a sparse-but-real site can't flip to failed
        // because of this filter.
        if (Array.isArray(d.primary_services)) {
          for (const svc of d.primary_services) {
            if (typeof svc === 'string' && svc.trim() && passesServiceHygiene(svc) && grounded('service', isGroundedText(svc, corpus))) {
              services.push({ name: svc.trim(), confidence: 0.85, evidence: [{ source_url: websiteUrl, excerpt: 'Primary service from website' }] });
            }
          }
        }
        if (Array.isArray(d.secondary_services)) {
          for (const svc of d.secondary_services) {
            if (typeof svc === 'string' && svc.trim() && passesServiceHygiene(svc) && grounded('service', isGroundedText(svc, corpus))) {
              services.push({ name: svc.trim(), confidence: 0.60, evidence: [{ source_url: websiteUrl, excerpt: 'Secondary service from website' }] });
            }
          }
        }
        if (Array.isArray(d.locations_cities)) {
          // Stage 11 / Fix 3: hygiene-filter the LLM output before
          // ingesting. The LLM has occasionally returned sentence
          // fragments ("the Pacific Northwest for", "and pay all
          // necessary taxes and fees…") that surfaced as location pills.
          // sanitiseLocations drops the obvious junk; the prompt update
          // above tells the LLM to stop producing them in the first place.
          const cleanLocs = sanitiseLocations(
            d.locations_cities.filter((v): v is string => typeof v === 'string' && grounded('location', isGroundedLocation(v, pageVisibleText)))
          );
          for (let i = 0; i < cleanLocs.length; i++) {
            const loc = cleanLocs[i];
            if (loc) {
              locations.push({ name: loc.trim(), type: 'city', confidence: i === 0 ? 0.85 : 0.70, evidence: [{ source_url: websiteUrl, excerpt: 'Location from website' }] });
            }
          }
        }
        if (d.phone && typeof d.phone === 'string' && grounded('phone', isGroundedPhone(d.phone, phoneCorpus))) { phone = d.phone; phoneSource = 'model-json'; }
        if (d.email && typeof d.email === 'string' && grounded('email', isGroundedEmail(d.email, corpus))) email = d.email;
        const wholeAddress = typeof d.address === 'string' ? groundAddress(d.address, addressText, pageAddresses) : undefined;
        if (d.address && typeof d.address === 'string' && grounded('address', !!wholeAddress)) address = wholeAddress;
        if (Array.isArray(d.office_addresses)) {
          const seen = new Set<string>();
          for (const a of d.office_addresses) {
            if (typeof a !== 'string') continue;
            const whole = groundAddress(a, addressText, pageAddresses);
            if (!grounded('office_address', !!whole)) continue;
            const line = whole as string;
            const key = line.toLowerCase();
            if (line.length < 8 || line.length > 200 || seen.has(key)) continue;
            seen.add(key);
            officeAddresses.push(line);
          }
          officeAddresses = officeAddresses.slice(0, 20);
        }
        if (dropped.length) console.log(`[Firecrawl] dropped extracted values not found on the page: ${dropped.join(',')}`);
        if (Array.isArray(d.brand_colors)) {
          for (const c of d.brand_colors) {
            if (typeof c === 'string' && grounded('brand_color', isGroundedColor(c, corpus))) colors.push(c);
          }
        }
        if (Array.isArray(d.fonts)) for (const f of d.fonts) { if (typeof f === 'string' && grounded('font', isDeclaredFont(f, fontSource))) fonts.push(f); }

        evidence.push({ source_url: websiteUrl, excerpt: `Structured extraction via Firecrawl /scrape json format` });
      }
    } catch (err) {
      console.warn('[Firecrawl] json extraction handling failed:', err);
    }

    // No usable summary from the extraction: the site's own description (meta or
    // og:description) comes before any paragraph lifted from the page body.
    if (!businessSummary && pageHasBodyBeyond('', visibleMarkdownText(homepageMarkdown))) {
      for (const raw of siteDescriptions(homepageHtml, metaDescriptions)) {
        const described = cleanProseForDisplay(raw);
        if (passesSummaryHygiene(described)) { businessSummary = described; break; }
      }
    }
    // Step 4: If the JSON extraction didn't give us services/locations, scrape priority pages and parse markdown
    await mapDone;
    if (services.length === 0 || locations.length === 0) {
      console.log(`[Firecrawl] Missing data (services=${services.length}, locations=${locations.length}), scraping priority pages...`);

      const pagesContent: string[] = homepageMarkdown ? [homepageMarkdown] : [];

      // Scrape up to 4 additional priority pages, side by side so the round
      // costs one page limit, not four. A page that fails is skipped.
      const pageLimit = Math.min(FIRECRAWL_LIMITS.pageMs, remainingMs());
      const pageResults = await Promise.all(
        urlsToScrape.slice(1, 5).map(async (pageUrl) => {
          try {
            const pageResult = await firecrawlFetch('/scrape', buildPageScrapeBody(pageUrl), pageLimit, host) as {
              success?: boolean;
              data?: { markdown?: string };
            };
            if (pageResult.success !== false && pageResult.data?.markdown) {
              console.log(`[Firecrawl] Scraped ${pageUrl} (${pageResult.data.markdown.length} chars)`);
              return pageResult.data.markdown;
            }
          } catch {
            // skip failed pages
          }
          return null;
        }),
      );
      for (const markdown of pageResults) if (markdown) pagesContent.push(markdown);

      const distinctPages = [...new Set(pagesContent)];
      if (distinctPages.length > 0) {
        const allContent = distinctPages.join('\n\n');
        const allVisibleText = `${pageVisibleText}\n${visibleMarkdownText(allContent)}`;
        const parsed = parseMarkdownForInsights(allContent, pageTitle, websiteUrl);
        addressText = addressSearchText([...addressParts, { text: allContent, markdown: true }]);
        phoneCorpus += `\n${visibleMarkdownText(allContent)}`;

        if (services.length === 0 && parsed.services.length > 0) {
          // p4-1b: same per-item hygiene as the LLM path — the markdown
          // parser's own checks are structural (length, lead words) and
          // let promo/badge text through.
          services = parsed.services.filter((s) => passesServiceHygiene(s.name));
          console.log(`[Firecrawl] Parsed ${parsed.services.length} services from markdown (${services.length} after hygiene)`);
        }
        if (locations.length === 0 && parsed.locations.length > 0) {
          // Stage 11 / Fix 3: same hygiene filter for the markdown
          // fallback path. The "serving the Pacific Northwest for"
          // shape came from this branch on Belred.
          const cleanParsedLocs = parsed.locations.filter((l) =>
            // sanitiseLocations works on raw strings; the markdown
            // parser produces structured {name, type, ...} entries.
            // Reuse the per-string hygiene check directly.
            !!l.name && sanitiseLocations([l.name]).length > 0 && isGroundedLocation(l.name, allVisibleText)
          );
          locations = cleanParsedLocs;
          console.log(`[Firecrawl] Parsed ${locations.length} locations from markdown (after sanitise)`);
        }
        if (!phone) { const home = homepagePhone(homepageMarkdown); phone = home ?? parsed.phone; if (phone) phoneSource = home ? 'homepage-markdown' : 'subpage'; }
        if (!email && parsed.email) email = parsed.email;
        if (!address && parsed.address) address = groundAddress(parsed.address, addressText, pageAddresses);
        if (!businessSummary && parsed.businessSummary && pageHasBodyBeyond(parsed.businessSummary, visibleMarkdownText(homepageMarkdown)) && isGroundedSummary(parsed.businessSummary, allVisibleText)) {
          // Stage 11 / Fix 3: gate the markdown-fallback summary on the
          // same hygiene check so consent-boilerplate paragraphs don't
          // sneak through this path either.
          if (passesSummaryHygiene(parsed.businessSummary)) {
            businessSummary = parsed.businessSummary;
          }
        }

        evidence.push({ source_url: websiteUrl, excerpt: `Parsed ${pagesContent.length} pages for business data` });
      }
    }

    // No grounded summary from the extraction: use the page's own first paragraph
    // of prose. A thin page has none.
    if (!businessSummary) {
      const paragraph = parseMarkdownForInsights(homepageMarkdown, pageTitle, websiteUrl).businessSummary;
      if (paragraph && passesSummaryHygiene(paragraph) && pageHasBodyBeyond('', visibleMarkdownText(homepageMarkdown))) businessSummary = paragraph;
    }

    // When the extraction model found an office list (two or more) it can miss some.
    // Every full street address the page itself writes out is added, once per number and ZIP.
    for (const a of officeAddresses.length >= 2 ? extractStreetAddresses(pageVisibleText) : []) {
      if (officeAddresses.length >= 20) break;
      officeAddresses.push(a);
    }
    officeAddresses = dedupeOfficeAddresses(officeAddresses);

    // The platform comes from the page source only: a generator meta tag or an
    // asset path that belongs to one platform. The extraction model's guess is not used.
    const cmsDetected = detectPlatform(`${homepageHtml}\n${metaText}\n${homepageMarkdown}`);

    // Build key pages list
    const listedPages = new Set(keyPages.map((k) => pageKey(k.url)));
    const genericPageTitles = genericTitles(pageTitle, mapTitles.values());
    for (const url of urlsToScrape.slice(1, 8)) {
      try {
        if (!isRealPageUrl(url) || listedPages.has(pageKey(url))) continue;
        listedPages.add(pageKey(url));
        keyPages.push({ url, title: keyPageTitle(url, mapTitles.get(url), genericPageTitles), reason: 'High-signal page' });
      } catch { /* skip */ }
    }

    const primaryServices = services.filter(s => s.confidence >= 0.75);
    const secondaryServices = services.filter(s => s.confidence < 0.75);
    const primaryLocations = locations.filter(l => l.confidence >= 0.75);
    const secondaryLocations = locations.filter(l => l.confidence < 0.75);

    // Deterministic brand-color & font extraction from the homepage HTML.
    // Runs after the LLM /extract so we can merge: deterministic results
    // take precedence (their confidence is higher than the LLM 0.80), but
    // any LLM-only finds are preserved so we don't regress on sites where
    // the LLM happens to nail it. De-dupe is case-insensitive on the value.
    // We also build parallel `color_sources` / `font_sources` arrays so
    // field-mapping.ts can read the per-entry confidence instead of the
    // hard-coded 0.85 / 0.80 fallback it used pre-Stage-5.
    const colorSources: { hex: string; source: 'theme-color' | 'css' | 'llm'; confidence: number }[] = [];
    const fontSources: { family: string; source: 'google-fonts' | 'bunny-fonts' | 'css' | 'llm'; confidence: number }[] = [];
    // Seed the source arrays with whatever the LLM had so far.
    for (const c of colors) colorSources.push({ hex: c, source: 'llm', confidence: 0.8 });
    for (const f of fonts) fontSources.push({ family: f, source: 'llm', confidence: 0.8 });

    if (homepageHtml || firstPartyStyle) {
      // S3.1: deterministic precedence-aware phone extraction. Header-first,
      // then hero/above-fold, then tel: links, then footer. Beats the prior
      // first-match-wins behaviour that surfaced back-office / fax numbers
      // on most law-firm sites because the footer was first to match in
      // markdown order on some renders. Deterministic top result OVERRIDES
      // the LLM phone if it disagrees — the precedence rules give us a
      // stronger signal than the LLM's prose-level guess.
      try {
        // The rendered page can differ from what the site serves: a script may
        // swap in a visitor-specific or tracking number (Reimer's rendered header
        // shows (518) 213-3773, its served header (716) 272-2371). A rendered
        // number the served HTML never writes was injected by a script, so the
        // served number wins. When the served HTML does write it too, the higher
        // ranked of the two wins, and a tie goes to the served one.
        const rendered = extractPhoneFromHtml(homepageHtml)[0];
        const served = firstPartyStyle ? extractPhoneFromHtml(firstPartyStyle)[0] : undefined;
        const injected = !!rendered && !!served && !isGroundedPhone(rendered.phone, phoneEvidenceText(firstPartyStyle ?? ''));
        const useServed = !!served && (!rendered || injected || served.confidence >= rendered.confidence);
        const detPhones = useServed ? [served] : rendered ? [rendered] : [];
        const detFrom = useServed ? 'served' : 'rendered';
        if (served && rendered && served.digits !== rendered.digits) console.log(`[Firecrawl] phone differs: served ${served.phone}@${served.source} rendered ${rendered.phone}@${rendered.source} -> ${useServed ? 'served' : 'rendered'}${injected ? ' (rendered number is not in the served page)' : ''}`);
        if (detPhones.length > 0) {
          const top = detPhones[0];
          if (!phone || phone.replace(/\D/g, '').slice(-10) !== top.digits) {
            console.log(
              `[Firecrawl] Phone override: deterministic ${top.phone} (${top.source} @ ${top.confidence}) replaces LLM ${phone || '(none)'}`
            );
            phone = top.phone;
            phoneSource = `deterministic-${detFrom}:${top.source}`;
          } else {
            phoneSource = `${phoneSource}+deterministic-${detFrom}-agrees`;
          }
        }
      } catch (err) {
        console.warn('[Firecrawl] Deterministic phone extraction failed:', err);
      }

      try {
        const detColors = extractColorsFromHtml(homepageHtml);
        const declared = (list: ReturnType<typeof extractFontsFromHtml>) => list.filter((f) => isDeclaredFont(f.family, fontSource));
        let detFonts = declared(extractFontsFromHtml(homepageHtml));
        if (detFonts.length === 0 && firstPartyStyle) detFonts = declared(extractFontsFromHtml(firstPartyStyle));
        const seenColors = new Set(colors.map((c) => c.toLowerCase()));
        // Prepend deterministic results in order so the higher-confidence
        // theme-color / CSS-frequency hits land at the front of the array.
        for (let i = detColors.length - 1; i >= 0; i--) {
          const c = detColors[i];
          if (!seenColors.has(c.hex.toLowerCase())) {
            colors.unshift(c.hex);
            colorSources.unshift({ hex: c.hex, source: c.source, confidence: c.confidence });
            seenColors.add(c.hex.toLowerCase());
          }
        }
        for (let i = 0; i < fonts.length; i++) fonts[i] = fontSources[i].family = realFontFamily(fonts[i]);
        const seenFonts = new Set(fonts.map((f) => f.toLowerCase()));
        for (let i = detFonts.length - 1; i >= 0; i--) {
          const f = detFonts[i];
          const family = realFontFamily(f.family);
          if (!seenFonts.has(family.toLowerCase())) {
            fonts.unshift(family);
            fontSources.unshift({ family, source: f.source, confidence: f.confidence });
            seenFonts.add(family.toLowerCase());
          }
        }
        for (let i = 0; i < fonts.length; i++) {
          const base = fallbackFaceFamily(fonts[i]);
          if (base && (isDeclaredFont(base, fontSource) || fonts.some((f) => f.toLowerCase() === base.toLowerCase()))) fonts[i] = fontSources[i].family = base;
        }
        for (let i = fonts.length - 1; i >= 0; i--) {
          if (fonts.findIndex((f) => f.toLowerCase() === fonts[i].toLowerCase()) !== i) { fonts.splice(i, 1); fontSources.splice(i, 1); }
        }
        console.log(
          `[Firecrawl] Deterministic extractor merged: ${detColors.length} colors, ${detFonts.length} fonts. Final: ${colors.length} colors, ${fonts.length} fonts.`
        );
      } catch (err) {
        console.warn('[Firecrawl] Deterministic branding extraction failed:', err);
      }
    }

    if (phone && !isGroundedPhone(phone, phoneCorpus)) phone = undefined;

    // Stage 10 / Fix 1: post-process brand_name through the sanitiser so
    // meta-title-shaped values get replaced with cleaner fallbacks
    // (og:site_name → title segments → H1 → domain). Logs what was
    // chosen so we can spot-check on real onboardings.
    // Stage 12 / Fix A: highest-trust structured source — the homepage's
    // JSON-LD Organization/LocalBusiness/*Business/*Clinic name. Preferred
    // over the raw LLM candidate, which produced one-word junk like "Walk"
    // (from "Walk-In" copy) on Midwest Express Clinic.
    const jsonLdName = extractJsonLdName(homepageHtml);
    const siteNames = extractSiteNames(homepageHtml);
    const brandBeforeSanitise = brandName;
    brandName = sanitiseBrandName({
      jsonLdName,
      logoAlt: siteNames.logoAlt,
      rawCandidate: brandName,
      ogSiteName: ogSiteName ?? siteNames.ogSiteName,
      applicationName: siteNames.applicationName,
      websiteName: siteNames.websiteName,
      copyrightHolder: siteNames.copyrightHolder,
      pageTitle: pageTitle || undefined,
      h1: firstH1,
      websiteUrl,
    });
    if (brandBeforeSanitise !== brandName) {
      console.log(`[Firecrawl] brand_name sanitised: "${brandBeforeSanitise}" → "${brandName}"`);
    }

    console.log(`[Firecrawl] phone: value=${phone ?? 'none'} source=${phone ? phoneSource : 'none'}`);
    console.log(`[Firecrawl] Final: brand="${brandName}", services=${services.length}, locations=${locations.length}, screenshot=${!!screenshotUrl}, cms=${cmsDetected || 'none'}, colors=${colors.length}, fonts=${fonts.length}`);

    return {
      branding: {
        screenshot_url: screenshotUrl,
        logo_url: logoUrl,
        colors,
        fonts,
        color_sources: colorSources,
        font_sources: fontSources,
      },
      insights: {
        brand_name: brandName,
        business_summary: businessSummary,
        primary_services: primaryServices,
        secondary_services: secondaryServices,
        primary_locations: primaryLocations,
        secondary_locations: secondaryLocations,
        contact_public: (phone || email || address || officeAddresses.length > 0)
          ? { phone, email, address, ...(officeAddresses.length > 1 || (officeAddresses.length === 1 && !address) ? { addresses: addressesMainFirst(address, officeAddresses) } : {}) }
          : undefined,
        social_links: socialLinks,
        key_pages: keyPages,
      },
      tech_stack: cmsDetected ? { cms: cmsDetected } : undefined,
      evidence,
    };
  }
}
