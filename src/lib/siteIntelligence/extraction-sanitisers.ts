// =============================================================
// Extraction sanitisers — location + business summary
// =============================================================
//
// Stage 11 / Fix 3. The Firecrawl LLM /extract pipeline frequently
// returned sentence-fragment garbage as primary_market entries and
// marketing-consent / terms-of-service boilerplate as business_summary.
// Real-world observed values on belred.com:
//
//   primary_market: ["the Pacific Northwest for",
//                    "and pay all necessary taxes and fees required to
//                    work in those areas"]
//   business_summary: "Belred focuses on History, Awards and Certifications,
//                      and Core Values serving the Pacific Northwest for and
//                      and pay all necessary taxes and fees required to work in"
//
// These leaked into the welcome wizard, the admin Create analysis
// panel, and the Step 3 WHAT WE FOUND panel. Both sanitisers run
// AFTER the LLM extract step and drop low-quality candidates; the
// business_summary one additionally provides a generic vertical-
// appropriate fallback when everything gets rejected so the panel
// always has something readable.

// ---------------------------------------------------------------
// Location sanitiser
// ---------------------------------------------------------------

const MAX_LOCATION_LENGTH = 30;

// Words that strongly suggest a sentence-fragment rather than a place
// name. Lowercased; substring match.
const LOCATION_REJECT_WORDS = [
  'pay', 'tax', 'taxes',
  'required to', 'compliance', 'license', 'licensed', 'regulation',
  'permit', 'permits',
  // Stage 12 / Fix 4: user-type descriptors. Real-world failure on
  // reimerhvac.com — "local homeowners since" / "locals" surfaced as
  // location pills. A candidate containing any of these is a sentence
  // fragment about the audience, not a place name.
  'homeowners', 'residents', 'customers', 'clients', 'businesses',
];

// Trailing prepositions — if a candidate ENDS with one of these (after
// whitespace), it's almost certainly a mid-sentence fragment.
const TRAILING_PREPOSITIONS = ['for', 'to', 'in', 'of', 'with', 'by', 'and', 'or', 'on', 'at'];

// Stage 12 / Fix 4: US state + DC + Canadian-province abbreviations.
// Used to whitelist short comma-segments ("Buffalo, NY" passes; "Buffalo,
// Ro" fails because "Ro" isn't on this list). Lowercased — comparison
// is case-insensitive on the comma segments below.
const VALID_REGION_ABBREVS = new Set([
  // US states
  'al', 'ak', 'az', 'ar', 'ca', 'co', 'ct', 'de', 'fl', 'ga',
  'hi', 'id', 'il', 'in', 'ia', 'ks', 'ky', 'la', 'me', 'md',
  'ma', 'mi', 'mn', 'ms', 'mo', 'mt', 'ne', 'nv', 'nh', 'nj',
  'nm', 'ny', 'nc', 'nd', 'oh', 'ok', 'or', 'pa', 'ri', 'sc',
  'sd', 'tn', 'tx', 'ut', 'vt', 'va', 'wa', 'wv', 'wi', 'wy',
  'dc',
  // Canadian provinces / territories
  'ab', 'bc', 'mb', 'nb', 'nl', 'ns', 'nt', 'nu', 'on', 'pe', 'qc', 'sk', 'yt',
]);

// Stage 12 / Fix 4: short-word whitelist for in-name abbreviations
// — "St. Louis", "Mt Vernon", "Ft Worth" should pass even though "St"
// / "Mt" / "Ft" are 2 chars. Case-insensitive; punctuation stripped
// for the comparison.
const SHORT_WORD_WHITELIST = new Set(['st', 'mt', 'ft']);

/**
 * Hygiene check on a single primary_market / location candidate.
 * Returns true if the string looks like a real place name (city, region,
 * county, state, country) and false if it looks like a sentence fragment
 * or boilerplate substring.
 */
export function passesLocationHygiene(candidate: string | undefined | null): boolean {
  if (!candidate) return false;
  const trimmed = candidate.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_LOCATION_LENGTH) return false;

  const lc = trimmed.toLowerCase();

  // Sentence fragments often start with the article "the" — real place
  // names don't ("The Bronx" being the rare exception, but it's a
  // borough not a service area in any of our fixture verticals).
  if (lc.startsWith('the ')) return false;

  // Stage 12 / Fix 4: "local " as a leading word almost always introduces
  // descriptive copy about the audience, not a place name. Reimer scrape
  // surfaced "local homeowners since" / "local residents in" as location
  // pills. "Local" alone is not a city/region.
  if (lc.startsWith('local ')) return false;

  // Substring rejects — any of the boilerplate license/tax/regulation
  // words or user-type descriptors in the candidate kills it.
  for (const w of LOCATION_REJECT_WORDS) {
    if (lc.includes(w)) return false;
  }

  // Trailing preposition → mid-sentence fragment. Skip this check when
  // the trailing token is preceded by a comma — that pattern is always
  // "City, <state/province abbrev>", and some abbreviations happen to
  // collide with preposition words ("ON" for Ontario vs "on" the prep,
  // "AT" if it ever lands here, etc.). The comma-segment check below
  // handles those cases properly.
  for (const prep of TRAILING_PREPOSITIONS) {
    if (lc === prep) return false;
    if (lc.endsWith(` ${prep}`) && !lc.endsWith(`, ${prep}`)) return false;
  }

  // " and " as a connector word inside the candidate suggests it's a
  // sentence fragment ("services and locations"). Real multi-word
  // place names don't use "and" as a connector (no "Smith and Jones,
  // OH"). Allow it only when the whole candidate is short and ends
  // with a proper noun pattern — but the easier guardrail is: reject
  // any candidate containing " and " as a standalone token.
  if (/\s+and\s+/i.test(trimmed)) return false;

  // Stage 12 / Fix 4: comma-segment validation. Real failure on Reimer
  // — "Buffalo, Ro" came through, truncated mid-state-name. Whitelist
  // approach: each comma segment beyond the first that's 1-3 chars
  // must be a real US state / Canadian province abbreviation. Longer
  // segments aren't checked here (handled by the word-length rule
  // below).
  const commaSegments = trimmed.split(',').map((s) => s.trim());
  if (commaSegments.length > 1) {
    for (let i = 1; i < commaSegments.length; i++) {
      const seg = commaSegments[i];
      if (seg.length === 0) return false;
      if (seg.length <= 3 && !VALID_REGION_ABBREVS.has(seg.toLowerCase())) {
        return false;
      }
    }
  }

  // Stage 12 / Fix 4: 1-2 char word check. Same Reimer failure shape
  // — "locals, ou" had "ou" as a truncated word. Walk every whitespace-
  // separated token in the candidate (ignoring commas/dots/etc.); any
  // token that's 1-2 chars must be on the SHORT_WORD_WHITELIST (St,
  // Mt, Ft) or a state abbreviation. Otherwise it's mid-word noise.
  const tokens = trimmed.split(/[\s.,]+/).filter(Boolean);
  for (const tok of tokens) {
    if (tok.length <= 2) {
      const tokLc = tok.toLowerCase().replace(/\W/g, '');
      if (
        tokLc.length > 0 &&
        !SHORT_WORD_WHITELIST.has(tokLc) &&
        !VALID_REGION_ABBREVS.has(tokLc)
      ) {
        return false;
      }
    }
  }

  return true;
}

/**
 * Filter an array of LLM-extracted location candidates down to the ones
 * that pass hygiene. Order preserved.
 */
export function sanitiseLocations(candidates: readonly string[]): string[] {
  return candidates.filter((c) => passesLocationHygiene(c));
}

// ---------------------------------------------------------------
// Business summary sanitiser
// ---------------------------------------------------------------

// Phrases / substrings that flag a summary candidate as
// terms-of-service / marketing-consent / privacy boilerplate rather
// than an actual business description. Lowercased. Stage 12 / Fix 3
// extended this with promotional/coupon disclaimers after the Reimer
// HVAC scrape pulled in "Cannot be combined with other offers or
// memberships. Must be presented at time of proposal. Some exclusions
// may apply. Offers expire on 6/30/26" as the business summary.
const SUMMARY_REJECT_PHRASES = [
  // Form prompts and calls to action are page furniture, not a business description
  'fill out',
  'form below',
  'respond to you',
  'click here',
  // Original Stage 11 set — marketing-consent / privacy / TOS
  'consent',
  'agree to receive',
  'marketing and promotional',
  'promotional texts',
  'promotional calls',
  'privacy policy',
  'terms of service',
  'terms and conditions',
  'data rates',
  'opt out',
  'opt-out',
  'stop to opt',
  'reply stop',
  'by checking this box',
  'by clicking this box',
  'msg & data',
  'message and data',
  // Stage 12 / Fix 3 — promotional / coupon disclaimer copy
  'cannot be combined',
  'with other offers',
  'memberships',
  'presented at time',
  'exclusions may apply',
  'exclusions apply',
  'offers expire',
  'offer expires',
  'valid at participating',
  'limited time',
  'while supplies last',
  'see store for details',
  'see dealer for details',
  'restrictions apply',
  'void where prohibited',
  'additional terms',
  // p4-1b — e-commerce product-card badge text. Real-world failure on
  // the4x4store.co.za (Shopify): the homepage product grid rendered to
  // markdown as "\- \| / Save up to % Save % Save up to Save Sale Sold
  // out In stock" and shipped as the business description. 'sale' alone
  // is too collision-prone as a substring ("wholesale", legitimate
  // "short sale negotiation" services) — the multi-word badge phrases
  // below are the safe discriminators; structural junk is additionally
  // caught by passesProseShape.
  'save up to',
  'sold out',
  'in stock',
  'add to cart',
  'free shipping',
  'shop now',
  'view cart',
  // E2E F1 (2026-06-11 run) — Shopify CART-DRAWER copy. The badge-strip
  // fix above held, but the4x4store's homepage markdown ALSO carries the
  // cart drawer ("R 0.00Subtotal - Tax included. Shipping calculated at
  // checkout.") which is prose-SHAPED — passesProseShape correctly lets
  // it through (8 distinct words, one symbol token), so the phrase layer
  // has to know cart furniture by name.
  'subtotal',
  'tax included',
  'shipping calculated',
  'checkout',
  'your cart',
];

// Cookie-banner, consent-manager and privacy-notice wording, whatever the site's
// banner plugin calls its categories. "cookie" alone is not enough to reject (a
// bakery sells cookies); a cookie plus the browser, device, site or consent
// vocabulary around it is the banner.
const CONSENT_BOILERPLATE = [
  /\bcookies?\b(?=[\s\S]*\b(?:browser|device|website|site|consent|track\w*|polic\w+|preferences?|stor\w+|access\w*|accept|banner|analytics)\b)/i,
  /\b(?:technical|functional|necessary|statistical|marketing)\s+(?:storage|cookies)\b/i,
  /\bstrictly necessary\b|\blegitimate purpose\b|\bsubscriber or user\b|\belectronic communications network\b|\bbrowsing behaviou?r\b|\bunique ids?\b|\btracking technolog\w+|\bdo not sell\b/i,
  /\b(?:GDPR|CCPA|CPRA|ePrivacy)\b|\bprivacy (?:notice|statement|settings|preferences)\b|\bdata protection\b|\bpersonal (?:data|information)\b|\bwithdraw(?:ing)? (?:your )?consent\b/i,
];

// Button and link labels a consent manager or dialog prints. A run of these, with or
// without spaces between them, is page furniture whatever the site's banner plugin is.
const UI_LABEL_WORDS = new Set([
  'accept', 'deny', 'reject', 'decline', 'save', 'view', 'preferences', 'preference', 'manage', 'close',
  'allow', 'settings', 'customize', 'customise', 'consent', 'agree', 'dismiss', 'cancel', 'opt', 'cookies',
]);
const SENTENCE_WORDS = new Set([
  'the', 'a', 'an', 'and', 'of', 'in', 'for', 'to', 'with', 'is', 'are', 'we', 'our', 'your', 'on', 'by', 'at',
  'from', 'that', 'who', 'you', 'their', 'as', 'or', 'it', 'has', 'have', 'serving', 'serves',
]);

/**
 * True when the text is a run of UI labels rather than a sentence: words glued
 * together without a space ("DenyView", "preferencesSave"), mostly button vocabulary
 * ("Accept all Reject all Customize"), or no sentence words at all.
 */
export function looksLikeUiChrome(text: string): boolean {
  let glued = 0;
  for (const word of text.match(/\p{L}+/gu) ?? []) {
    const parts = word.split(/(?<=\p{Ll})(?=\p{Lu})/u);
    if (parts.length < 2) continue;
    glued++;
    if (parts.some((part) => UI_LABEL_WORDS.has(part.toLowerCase()))) return true;
  }
  if (glued >= 2) return true;
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  if (words.length === 0) return true;
  if (words.filter((w) => UI_LABEL_WORDS.has(w)).length / words.length >= 0.3) return true;
  if (words.filter((w) => SENTENCE_WORDS.has(w)).length < 1) return true;
  return false;
}

const MIN_SUMMARY_LENGTH = 30;
const MAX_SUMMARY_LENGTH = 400;

/**
 * p4-1b: structural prose check, phrase-list-independent. Badge strips,
 * nav soup, and spec tables fail on SHAPE no matter what words they
 * use, so this catches the junk the (necessarily incomplete)
 * SUMMARY_REJECT_PHRASES list misses. A real 1-2 sentence business
 * description passes all three rules comfortably:
 *
 *   1. Letterless-token density: prose almost never exceeds ~1 symbol
 *      token ("&", "—") per sentence; badge strips are full of "-",
 *      "|", "/", "%" tokens (the the4x4store fixture is 28%).
 *   2. Minimum 5 real words — below that it's a label, not a summary
 *      (and the 30-char floor already rejects most of these).
 *   3. Word repetition: badge strips repeat short tokens ("Save" ×4);
 *      prose has high unique-word ratios. Only applied at 8+ words so
 *      short legitimate summaries can't trip it.
 */
export function passesProseShape(candidate: string): boolean {
  const tokens = candidate.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;

  const letterless = tokens.filter((t) => !/\p{L}/u.test(t)).length;
  if (letterless / tokens.length > 0.15) return false;

  const words = tokens
    .filter((t) => /\p{L}/u.test(t))
    .map((t) => t.toLowerCase());
  if (words.length < 5) return false;

  if (words.length >= 8) {
    const unique = new Set(words);
    if (unique.size / words.length < 0.6) return false;
  }

  return true;
}

/**
 * Decode the handful of HTML entities scraped markdown carries, then
 * strip any HTML tags. Firecrawl decodes a page's entity-encoded markup
 * when it builds markdown, so a hero `<video>`/`<source>` embed can
 * arrive as literal tags inside otherwise-plain prose. Nothing stripped
 * them before, so they rendered verbatim in the WHAT WE FOUND panel.
 */
export function stripHtmlTags(input: string): string {
  if (!input) return '';
  return input
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * True when HTML markup survives in a candidate summary: an opening or
 * closing tag, or a dangling attribute fragment left by a malformed tag
 * such as `<source src=" type="video/mp4">`, whose unclosed quote defeats
 * a plain `<[^>]*>` strip. Candidates that still carry markup are bounced
 * to the generic fallback rather than shipped.
 */
export function containsResidualMarkup(input: string | undefined | null): boolean {
  if (!input) return false;
  if (/<\/?[a-z]/i.test(input)) return true;
  if (/\b(?:src|href|class|style|type|controls|autoplay|playsinline|srcset|poster)\s*=\s*["']/i.test(input)) return true;
  return false;
}

/**
 * Hygiene check on a candidate business_summary. Returns true if the
 * text reads like a description of what the business does and false if
 * it looks like consent boilerplate, promo-badge noise, or another
 * flavour of non-prose copy.
 */
export function passesSummaryHygiene(candidate: string | undefined | null): boolean {
  if (!candidate) return false;
  const trimmed = candidate.trim();
  if (trimmed.length < MIN_SUMMARY_LENGTH || trimmed.length > MAX_SUMMARY_LENGTH) {
    return false;
  }

  // Markup guard: a scraped <video>/<source> hero embed, or any residual
  // tag/attribute fragment, must never ship as the summary.
  if (containsResidualMarkup(trimmed)) return false;

  const lc = trimmed.toLowerCase();
  for (const phrase of SUMMARY_REJECT_PHRASES) {
    if (lc.includes(phrase)) return false;
  }
  if (CONSENT_BOILERPLATE.some((re) => re.test(trimmed))) return false;
  if (looksLikeUiChrome(trimmed)) return false;

  // A banner or heading set in capitals is page furniture, not a description.
  const letters = trimmed.match(/\p{L}/gu) ?? [];
  if (letters.length >= 10 && letters.filter((c) => c === c.toUpperCase() && c !== c.toLowerCase()).length / letters.length > 0.8) return false;

  // Heuristic: a summary that's > 50% conjunction-and-fragment ("Belred
  // focuses on … serving the Pacific Northwest for and and pay all
  // necessary taxes…") tends to have repeated " and " patterns. Reject
  // anything with "and and" or three+ " and "s in a 200-char window.
  if (/\band\s+and\b/i.test(trimmed)) return false;
  const andCount = (trimmed.match(/\band\b/gi) ?? []).length;
  if (trimmed.length < 200 && andCount >= 4) return false;

  // p4-1b: structural backstop — see passesProseShape.
  if (!passesProseShape(trimmed)) return false;

  // A client review is a customer talking, not the business describing itself:
  // a quoted block, or first person singular ("I was hoping my attorney ...").
  if (/^\s*(?:>|["\u201C])/.test(trimmed)) return false;
  if (/\bI(?:['\u2019](?:m|ve|d|ll))?(?![\w'\u2019])/.test(trimmed) || /\b(?:my|me|myself)\b/i.test(trimmed)) return false;

  return true;
}

/**
 * Generic vertical-appropriate fallback for business_summary when the
 * LLM result fails hygiene and we have nothing else to fall back to.
 * Better to ship "[Brand] is a [vertical] business." than the consent
 * boilerplate.
 */
export function genericSummaryFallback(brandName: string, vertical?: 'law_firm' | 'home_services'): string {
  const safeBrand = brandName.trim() || 'This business';
  if (vertical === 'home_services') {
    return `${safeBrand} is a home services business.`;
  }
  if (vertical === 'law_firm') {
    return `${safeBrand} is a law firm.`;
  }
  return `${safeBrand} is a local business.`;
}

/**
 * Top-level sanitiser for business_summary. If the LLM-produced summary
 * passes hygiene, returns it. Otherwise returns the generic fallback so
 * downstream surfaces always have SOMETHING readable rather than a
 * paragraph of consent boilerplate or an empty string.
 */
export function sanitiseBusinessSummary(
  candidate: string | undefined,
  brandName: string,
  vertical?: 'law_firm' | 'home_services',
): string {
  if (passesSummaryHygiene(candidate)) {
    return (candidate as string).trim();
  }
  return genericSummaryFallback(brandName, vertical);
}

// ---------------------------------------------------------------
// Service-name sanitiser (p4-1b)
// ---------------------------------------------------------------

// Multi-word commerce-badge phrases that are page furniture, never a
// service or product-category name. Word-bounded so legitimate service
// names containing the words individually survive ("Short Sale
// Negotiation" passes; bare 'sale'/'save' are deliberately NOT here).
const SERVICE_REJECT_PATTERN =
  /\b(sold\s+out|in\s+stock|add\s+to\s+cart|free\s+shipping|shop\s+now|view\s+cart|checkout|learn\s+more|read\s+more)\b/i;

/**
 * Hygiene check on a single extracted service / product-category name.
 * A real one is a short noun phrase ("Personal Injury Law", "4x4
 * Suspension Kits") — never a price, a discount, or a stock label.
 * Applied PER ITEM: junk entries are dropped individually and the rest
 * of the scan is untouched (a sparse-but-real site must never flip to
 * failed because its service list got filtered — hasUsableContent has
 * four other signals).
 */
export function passesServiceHygiene(candidate: string | undefined | null): boolean {
  if (!candidate) return false;
  const trimmed = candidate.trim();
  if (trimmed.length < 3 || trimmed.length > 60) return false;
  if (!/\p{L}/u.test(trimmed)) return false;
  // Percentages and currency-amounts are promo text, not services.
  // (R = South African rand — Clixsy onboards ZA clients.)
  if (trimmed.includes('%')) return false;
  if (/[$€£]\s?\d|\bR\s?\d/.test(trimmed)) return false;
  if (SERVICE_REJECT_PATTERN.test(trimmed)) return false;
  return true;
}

/** Filter extracted service names down to the ones that pass hygiene. */
export function sanitiseServices(candidates: readonly string[]): string[] {
  return candidates.filter((c) => passesServiceHygiene(c));
}
