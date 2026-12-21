// =============================================================
// Brand-name sanitiser
// =============================================================
//
// Stage 10 / Fix 1. The Firecrawl LLM /extract result frequently
// returned `business_name` as a meta-title-style sentence instead of
// the short brand label — observed on real onboardings:
//
//   goarco.com         → "HVAC, Plumbing & Electrical Services in Ohio"
//   belred.com         → "BelRed Heating, Cooling, Plumbing & Electrical
//                         Services in Seattle, WA"
//   goodguysinjurylaw  → "Utah Personal Injury Attorney"
//
// Approach: tighter LLM prompt at the source (see firecrawl.ts) PLUS
// this guardrail. The guardrail tries every candidate it can find in
// order of preference, returns the first one that passes hygiene, and
// falls back to the domain root as a last resort.
//
// Hygiene rules are conservative — a string that passes is "almost
// certainly a brand label." Strings that fail aren't necessarily junk;
// they just don't pass the brand-label sniff test (too long, has commas,
// contains 2+ service-category keywords, embeds a US state name, etc.).

import { parse as parseHtml } from 'node-html-parser';
import { decodeEntities, visibleHtmlText } from './grounding';

export interface SanitiseInputs {
  /** Highest-trust structured source: the "name" of the first
   *  Organization / LocalBusiness / MedicalBusiness / *Business / *Clinic
   *  node found in the homepage's JSON-LD. Populated by the Firecrawl
   *  provider via extractJsonLdName(homepageHtml). */
  jsonLdName?: string;
  /** Alt text of the site's logo image (extractSiteNames). */
  logoAlt?: string;
  /** Whatever the LLM or markdown extractor produced as a brand_name. */
  rawCandidate?: string;
  /** og:site_name tag content if present in the page metadata. */
  ogSiteName?: string;
  /** <meta name="application-name"> content. */
  applicationName?: string;
  /** "name" of the JSON-LD WebSite node. */
  websiteName?: string;
  /** Holder named in the footer copyright line (extractSiteNames). */
  copyrightHolder?: string;
  /** Full <title> tag content. The sanitiser will try splitting on
   *  separators (`-`, `–`, `—`, `|`, `:`) to find a clean segment. */
  pageTitle?: string;
  /** First H1 on the page if known. */
  h1?: string;
  /** Original URL — used to derive a fallback brand from the domain. */
  websiteUrl: string;
}

// Service-category / qualifier keywords that, when present in
// abundance, strongly suggest a meta-title rather than a brand label.
// Lowercase, no punctuation. Order doesn't matter.
const GENERIC_KEYWORDS = [
  'hvac', 'plumbing', 'electrical', 'heating', 'cooling',
  'air conditioning', 'furnace', 'water heater',
  'attorney', 'attorneys', 'lawyer', 'lawyers',
  'law firm', 'law office', 'law offices',
  'services', 'service', 'repair', 'repairs', 'installation', 'maintenance',
  'roofing', 'pest control', 'garage door', 'garage doors',
];

// US state names + DC. Strings ending or containing " in <state>" almost
// always indicate a meta-title pattern ("HVAC … in Ohio", "… in Seattle, WA").
// We include both the long names and the postal codes so " WA" / " OH"
// pattern hits as well.
const US_STATE_TOKENS = [
  'alabama', 'alaska', 'arizona', 'arkansas', 'california', 'colorado',
  'connecticut', 'delaware', 'florida', 'georgia', 'hawaii', 'idaho',
  'illinois', 'indiana', 'iowa', 'kansas', 'kentucky', 'louisiana',
  'maine', 'maryland', 'massachusetts', 'michigan', 'minnesota', 'mississippi',
  'missouri', 'montana', 'nebraska', 'nevada', 'new hampshire', 'new jersey',
  'new mexico', 'new york', 'north carolina', 'north dakota', 'ohio',
  'oklahoma', 'oregon', 'pennsylvania', 'rhode island', 'south carolina',
  'south dakota', 'tennessee', 'texas', 'utah', 'vermont', 'virginia',
  'washington', 'west virginia', 'wisconsin', 'wyoming', 'district of columbia',
];
const US_STATE_POSTALS = [
  'al', 'ak', 'az', 'ar', 'ca', 'co', 'ct', 'de', 'fl', 'ga', 'hi', 'id',
  'il', 'in', 'ia', 'ks', 'ky', 'la', 'me', 'md', 'ma', 'mi', 'mn', 'ms',
  'mo', 'mt', 'ne', 'nv', 'nh', 'nj', 'nm', 'ny', 'nc', 'nd', 'oh', 'ok',
  'or', 'pa', 'ri', 'sc', 'sd', 'tn', 'tx', 'ut', 'vt', 'va', 'wa', 'wv',
  'wi', 'wy', 'dc',
];

const MAX_BRAND_LENGTH = 40;
const MAX_GENERIC_HITS_BEFORE_REJECT = 1;
const MAX_COMMA_CLAUSES_BEFORE_REJECT = 2;

// Single-word LLM junk. When the extractor returns ONE token and that token
// is a common UI / CTA / nav / section word, it is never a brand — this is
// the "Walk" bug (LLM grabbed "Walk" from "Walk-In" homepage copy for
// Midwest Express Clinic). Lowercase, exact single-token match only, so
// real multi-word brands containing these words ("Walk Family Dental") are
// unaffected.
const SINGLE_WORD_STOPWORDS = new Set([
  'walk', 'call', 'click', 'home', 'about', 'contact', 'services', 'service',
  'menu', 'search', 'login', 'book', 'open', 'now', 'here', 'more', 'learn',
  'get', 'view', 'see', 'read', 'welcome', 'hours', 'location', 'locations',
  'directions', 'reviews', 'careers', 'blog', 'news',
]);
// A one-word brand shorter than this is almost certainly noise.
const MIN_SINGLE_WORD_LENGTH = 3;

/**
 * Hygiene check: returns true if `name` looks like a brand label and
 * false if it looks like a meta-title / service-description sentence.
 */
export function passesBrandHygiene(name: string | undefined | null): boolean {
  if (!name) return false;
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_BRAND_LENGTH) return false;

  // 3+ comma-separated clauses is the "service A, service B, service C"
  // signature. Two clauses ("Smith, Jones & Associates") can still be a
  // valid brand, so the threshold is > MAX_COMMA_CLAUSES.
  if (trimmed.split(',').length > MAX_COMMA_CLAUSES_BEFORE_REJECT) return false;

  // Single-token guards (the "Walk" bug). A one-word candidate must clear a
  // higher bar: not a UI/CTA stopword, >= 3 chars, and capitalised — real
  // one-word brands render capitalised ("BelRed", "ARCO", "Acme"); an
  // all-lowercase single word is almost always scraped body copy.
  const tokens = trimmed.split(/\s+/);
  if (tokens.length === 1) {
    const token = tokens[0];
    const tokenLc = token.toLowerCase();
    if (SINGLE_WORD_STOPWORDS.has(tokenLc)) return false;
    if (token.length < MIN_SINGLE_WORD_LENGTH) return false;
    if (token === tokenLc) return false; // all-lowercase single word
  }

  const lc = trimmed.toLowerCase();

  // Count generic-keyword hits. Multiple service category mentions in a
  // single string strongly suggests a service-line listing rather than
  // a brand name. "Smith Plumbing" has 1 hit and passes; "HVAC, Plumbing
  // & Electrical Services" has 4 and fails.
  let genericHits = 0;
  for (const kw of GENERIC_KEYWORDS) {
    if (lc.includes(kw)) {
      genericHits++;
      if (genericHits > MAX_GENERIC_HITS_BEFORE_REJECT) return false;
    }
  }

  // State names in any of: " in <state>", trailing " <state>", or as a
  // leading prefix ("Utah Personal Injury Attorney"). All three are dead
  // giveaways for meta-title / service-category-with-geo shapes — the
  // brand label itself almost never starts with a US state name.
  for (const state of US_STATE_TOKENS) {
    if (
      lc.includes(` in ${state}`) ||
      lc.endsWith(` ${state}`) ||
      lc === state ||
      lc.startsWith(`${state} `)
    ) {
      return false;
    }
  }
  for (const postal of US_STATE_POSTALS) {
    // Match ", WA" or " WA" trailing the string (not just any "wa" substring).
    if (lc.endsWith(`, ${postal}`) || lc.endsWith(` ${postal}`)) return false;
  }

  return true;
}

/**
 * Strip the TLD and `www.` prefix from a URL's hostname and title-case
 * the remaining root. Used as the final fallback when no other candidate
 * passes hygiene.
 *
 * Examples:
 *   https://www.belred.com           → "Belred"
 *   https://goarco.com               → "Goarco"
 *   https://example.co.uk            → "Example"
 *   https://abc-law-firm.net         → "Abc Law Firm"
 */
export function domainBrandName(websiteUrl: string): string {
  let host: string;
  try {
    host = new URL(websiteUrl).hostname;
  } catch {
    // Fall back to a naive trim if the URL wasn't parseable.
    host = websiteUrl.replace(/^https?:\/\//, '').split('/')[0];
  }
  host = host.replace(/^www\./, '');
  // Drop the TLD(s). Most domains are one TLD; for co.uk-style we drop two
  // if the SLD looks like a country-code attempt (very short).
  const parts = host.split('.');
  let rootIdx = parts.length - 1;
  // Greedy: drop trailing labels until we're left with the first one
  // (the SLD). We don't try to be clever about country-code-second-level
  // domains — the goal is a label to title-case, not perfect hostname parsing.
  if (parts.length > 2 && parts[parts.length - 2].length <= 3) {
    rootIdx = parts.length - 3;
  } else {
    rootIdx = parts.length - 2;
  }
  if (rootIdx < 0) rootIdx = 0;
  const root = parts[rootIdx] || '';
  // Convert kebab/snake to spaced title-case.
  return root
    .split(/[-_]/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}

/**
 * Walk the title segments left-to-right AND right-to-left, returning the
 * first one that passes hygiene. Pages frequently put the brand in the
 * LAST segment (e.g. "Utah Personal Injury Attorney - Good Guys Injury
 * Law") so we deliberately check both directions.
 */
function titleSegmentCandidates(pageTitle: string): string[] {
  // Split on common title separators. Whitespace around separators is
  // intentional — we don't want to split "ARCO-Comfort" apart.
  const segments = pageTitle
    .split(/\s+[\-–—|:]\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) return [pageTitle.trim()];
  // De-dup while preserving order, longest first inside ties (so we don't
  // pull just the trivial last word out of multi-word brands).
  const seen = new Set<string>();
  const out: string[] = [];
  for (const seg of segments) {
    if (!seen.has(seg)) {
      seen.add(seg);
      out.push(seg);
    }
  }
  return out;
}

// Words that describe what a business does or where it is, never who it is.
// A name made only of these (plus US state names) is a page title, not a name.
const GENERIC_VOCAB = new Set([
  'personal', 'injury', 'injuries', 'accident', 'accidents', 'car', 'truck', 'motorcycle', 'wrongful', 'death',
  'attorney', 'attorneys', 'lawyer', 'lawyers', 'law', 'laws', 'firm', 'firms', 'office', 'offices', 'legal',
  'defense', 'criminal', 'family', 'divorce', 'estate', 'immigration', 'bankruptcy', 'dui',
  'hvac', 'plumbing', 'plumber', 'plumbers', 'electrical', 'electric', 'electrician', 'electricians', 'heating',
  'cooling', 'air', 'conditioning', 'furnace', 'water', 'heater', 'drain', 'sewer', 'repair', 'repairs',
  'installation', 'maintenance', 'service', 'services', 'home', 'roofing', 'pest', 'control', 'garage', 'door',
  'doors', 'emergency', 'residential', 'commercial', 'contractor', 'contractors', 'solutions',
  'top', 'best', 'rated', 'trusted', 'local', 'near', 'me', 'free', 'consultation', 'affordable', 'professional',
  'experienced', 'welcome', 'the', 'and', 'of', 'in', 'for', 'a', 'an', 'to', 'at', 'your', 'our', 'serving',
  'associates', 'group', 'partners', 'company', 'co', 'inc', 'llc', 'llp', 'pllc', 'pc', 'corp',
]);

const STATE_RE = new RegExp(`\\b(?:${US_STATE_TOKENS.map((t) => t.replace(/ /g, '\\s+')).join('|')})\\b`, 'gi');

/**
 * True when `name` is a practice area or service plus a place with no proper
 * name in it: "Utah Personal Injury Attorney", "New York HVAC Services",
 * "Personal Injury Lawyers In Florida", "Top". A place clause after " in " /
 * " serving " / " near " is ignored; US state names and capitalised postal codes
 * count as places.
 */
export function isGenericName(name: string): boolean {
  const cut = name.split(/\s+(?:in|serving|near)\s+/i)[0];
  const noStates = cut.replace(STATE_RE, ' ').replace(/\b[A-Z]{2}\b/g, (m, off: number) =>
    off > 0 && US_STATE_POSTALS.includes(m.toLowerCase()) ? ' ' : m,
  );
  const tokens = noStates.split(/[^A-Za-z0-9]+/).filter(Boolean);
  return !tokens.some((t) => !GENERIC_VOCAB.has(t.toLowerCase()));
}

function hasGenericWord(name: string): boolean {
  return name.split(/[^A-Za-z0-9]+/).some((t) => GENERIC_VOCAB.has(t.toLowerCase()) && t.length > 2);
}

function tidyName(raw: string): string {
  return decodeEntities(raw)
    .replace(/\s+/g, ' ')
    .replace(/[\s|\-–—:•·,]+$/, '')
    .replace(/^[\s|\-–—:•·,]+/, '')
    .trim();
}

const MAX_OWN_NAME_LENGTH = 60;

/**
 * The site's own name for itself (organization markup, logo alt text, site
 * name, copyright holder). Longer service lists are allowed here because the
 * site wrote the name; only a generic title or junk is refused.
 */
function passesOwnName(name: string): boolean {
  if (!name || name.length > MAX_OWN_NAME_LENGTH || !/[A-Za-z]/.test(name)) return false;
  const tokens = name.split(/\s+/);
  if (tokens.length === 1) {
    const lc = name.toLowerCase();
    if (SINGLE_WORD_STOPWORDS.has(lc) || name.length < MIN_SINGLE_WORD_LENGTH || name === lc) return false;
  }
  return !isGenericName(name);
}

/**
 * Page-title-grade sources (the extractor's guess, title segments, H1): the
 * usual hygiene, not generic, and a name that mixes in service words must share
 * a word with the domain, so "Melbourne Injury Lawyer" on andrewpickettlaw.com
 * is refused while "Jungle Law" on junglelaw.com is kept.
 */
function passesTitleGrade(name: string, domainRoot: string): boolean {
  if (!passesBrandHygiene(name) || isGenericName(name)) return false;
  if (!hasGenericWord(name)) return true;
  return name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .some((t) => t.length >= 4 && !GENERIC_VOCAB.has(t) && domainRoot.includes(t));
}

/**
 * Top-level: choose the best brand-label candidate from the available
 * signals, falling back through them in order of trust.
 *
 *   1. JSON-LD Organization/LocalBusiness/LegalService/*Business/*Clinic "name".
 *   2. Logo image alt text.
 *   3. Site name: og:site_name, application-name, JSON-LD WebSite name.
 *   4. Footer copyright holder.
 *      Steps 1-4 keep their order; a name that lists services loses only to
 *      a later one in that order that is its short label.
 *   5. The original LLM / markdown extractor result, if it passes.
 *   6. Each segment of the page title, if any pass.
 *   7. The H1, if it passes.
 *   8. Domain-derived name (always returns SOMETHING).
 * A generic descriptive title is refused at every step.
 */
export function sanitiseBrandName(inputs: SanitiseInputs): string {
  const own = [
    inputs.jsonLdName,
    inputs.logoAlt,
    inputs.ogSiteName,
    inputs.applicationName,
    inputs.websiteName,
    inputs.copyrightHolder,
  ];
  const ownNames = own.map((raw) => (raw ? tidyName(raw) : '')).filter(passesOwnName);
  // When the first name lists services ("Cellino Law Injury Attorneys"), a later
  // site name that is just its short label ("Cellino Law") is used instead.
  const [first] = ownNames;
  if (first) {
    if (passesBrandHygiene(first)) return first;
    const firstLc = first.toLowerCase();
    return ownNames.find((n) => passesBrandHygiene(n) && firstLc.includes(n.toLowerCase())) ?? first;
  }

  const domainRoot = domainBrandName(inputs.websiteUrl).toLowerCase().replace(/[^a-z0-9]/g, '');
  const titleGrade: string[] = [];
  if (inputs.rawCandidate) titleGrade.push(inputs.rawCandidate);
  if (inputs.pageTitle) titleGrade.push(...titleSegmentCandidates(inputs.pageTitle));
  if (inputs.h1) titleGrade.push(inputs.h1);
  for (const raw of titleGrade) {
    const name = tidyName(raw);
    if (passesTitleGrade(name, domainRoot)) return name;
  }
  return domainBrandName(inputs.websiteUrl);
}

// =============================================================
// JSON-LD organization-name extractor
// =============================================================
//
// Highest-trust brand source: structured data the site operator (or their
// CMS / SEO plugin) published. Scans every <script type="application/ld+json">
// block, JSON.parse-with-try/catch, walks single objects, arrays, and @graph
// containers, and returns the `name` of the first node whose @type is an
// Organization / LocalBusiness / MedicalBusiness / any *Business or *Clinic
// subtype. Pure + dependency-free so it unit-tests cleanly; the Firecrawl
// provider calls it with the homepage rawHtml and threads the result into
// SanitiseInputs.jsonLdName.

const ORGANIZATION_TYPES = new Set([
  'legalservice', 'professionalservice', 'attorney', 'notary', 'plumber', 'electrician', 'locksmith',
  'roofingcontractor', 'generalcontractor', 'housepainter', 'movingcompany', 'corporation', 'store', 'onlinestore',
]);

function isOrganizationType(rawType: unknown): boolean {
  const types = Array.isArray(rawType) ? rawType : [rawType];
  return types.some((t) => {
    if (typeof t !== 'string') return false;
    const lc = t.toLowerCase();
    return (
      lc === 'organization' ||
      lc.endsWith('business') || // LocalBusiness, MedicalBusiness, HomeAndConstructionBusiness…
      lc.endsWith('clinic') || // MedicalClinic, Clinic…
      lc === 'hospital' ||
      lc === 'physician' ||
      lc === 'dentist' ||
      lc === 'medicalorganization' ||
      ORGANIZATION_TYPES.has(lc)
    );
  });
}

function jsonLdNodes(html: string): Record<string, unknown>[] {
  const all: Record<string, unknown>[] = [];
  const blockRe =
    /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let block: RegExpExecArray | null;
  while ((block = blockRe.exec(html)) !== null) {
    let data: unknown;
    try {
      data = JSON.parse(block[1].trim());
    } catch {
      continue; // malformed JSON-LD — skip, never throw
    }
    const nodes: Record<string, unknown>[] = [];
    const collect = (d: unknown) => {
      if (Array.isArray(d)) {
        d.forEach(collect);
      } else if (d && typeof d === 'object') {
        const obj = d as Record<string, unknown>;
        nodes.push(obj);
        if (Array.isArray(obj['@graph'])) (obj['@graph'] as unknown[]).forEach(collect);
      }
    };
    collect(data);
    all.push(...nodes);
  }
  return all;
}

export function extractJsonLdName(html: string | undefined | null): string | undefined {
  if (!html) return undefined;
  for (const node of jsonLdNodes(html)) {
    if (isOrganizationType(node['@type']) && typeof node.name === 'string' && node.name.trim()) {
      return node.name.trim();
    }
  }
  return undefined;
}

const LOGO_ALT_NOISE =
  /\b(?:logo|logos|header|footer|main|site|new|image|img|icon|sticky|mobile|desktop|primary|link\s+to|go\s+to|home\s*page|homepage|back\s+to)\b/gi;

function logoAltName(alt: string): string {
  if (/[_/]|\.(?:png|jpe?g|svg|webp|gif)\b/i.test(alt)) return '';
  return tidyName(alt.replace(LOGO_ALT_NOISE, ' '));
}

const COPYRIGHT_RE =
  /(?:©|\(c\)|copyright)\s*(?:©)?\s*(?:\d{4}(?:\s*[-–—]\s*\d{4})?)?\s*[,:.]?\s*(?:by\s+)?([^|•·\n]{2,80}?)(?=\s*(?:\.\s|\.$|all\s+rights|\||•|·|–|—|\s-\s|privacy|terms|sitemap|powered|website\s+by|web\s+design|designed|$))/gi;

export interface SiteNames {
  logoAlt?: string;
  ogSiteName?: string;
  applicationName?: string;
  websiteName?: string;
  copyrightHolder?: string;
}

/**
 * Every name the homepage HTML gives for the site itself: logo alt text,
 * og:site_name, application-name, the JSON-LD WebSite name and the footer
 * copyright holder. Pure, never throws.
 */
export function extractSiteNames(html: string | undefined | null): SiteNames {
  const out: SiteNames = {};
  if (!html) return out;
  try {
    const root = parseHtml(html, { comment: false });
    const meta = (key: string, attr: 'name' | 'property') =>
      root.querySelectorAll('meta').find((m) => m.getAttribute(attr)?.toLowerCase() === key)?.getAttribute('content')?.trim() || undefined;
    out.ogSiteName = meta('og:site_name', 'property');
    out.applicationName = meta('application-name', 'name');
    for (const img of root.querySelectorAll('img')) {
      const alt = img.getAttribute('alt');
      if (!alt) continue;
      const marker = `${img.getAttribute('class') ?? ''} ${img.getAttribute('id') ?? ''} ${img.getAttribute('src') ?? ''} ${alt}`;
      if (!/logo/i.test(marker)) continue;
      const name = logoAltName(decodeEntities(alt));
      if (passesOwnName(name)) {
        out.logoAlt = name;
        break;
      }
    }
    const footers = root.querySelectorAll('footer');
    const footerHtml = footers.length > 0 ? footers.map((f) => f.toString()).join(' ') : html;
    const text = visibleHtmlText(footerHtml);
    for (const m of text.matchAll(COPYRIGHT_RE)) {
      const holder = tidyName(m[1]);
      if (passesOwnName(holder)) {
        out.copyrightHolder = holder;
        break;
      }
    }
  } catch {
    // unparseable HTML: no names from it
  }
  const websiteNode = jsonLdNodes(html).find((n) => {
    const types = Array.isArray(n['@type']) ? n['@type'] : [n['@type']];
    return types.includes('WebSite') && typeof n.name === 'string' && n.name.trim();
  });
  if (websiteNode) out.websiteName = (websiteNode.name as string).trim();
  return out;
}
