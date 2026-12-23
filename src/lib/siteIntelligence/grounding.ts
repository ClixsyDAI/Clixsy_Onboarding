// The JSON extraction is an LLM pass. On a thin page it fills the schema from
// imagination. A value is kept only when the page's own text backs it.

/** Homepage text under this many characters is too thin to trust a prose summary. */
export const THIN_PAGE_CHARS = 300;

function words(s: string): string[] {
  return s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
}

export function buildCorpus(parts: Array<string | undefined>): string {
  return parts.filter((p): p is string => typeof p === 'string').join('\n').toLowerCase();
}

/** True when every word of `value` (3+ letters) appears somewhere in the page. */
export function isGroundedText(value: string, corpus: string): boolean {
  const w = words(value);
  if (w.length === 0) return corpus.includes(value.trim().toLowerCase()) && value.trim().length > 0;
  return w.every((token) => corpus.includes(token));
}

const PHONE_SEP = '(?:[\\s.\\u00b7\\u2010-\\u2014\\u2212-]|&(?:ndash|mdash|thinsp|middot|minus);)*';
const PHONE_SHAPE = new RegExp(`(?<!\\d)(?:\\+?1${PHONE_SEP})?\\(?(\\d{3})\\)?${PHONE_SEP}(\\d{3})${PHONE_SEP}(\\d{4})(?!\\d)`, 'g');

/** The 10-digit phone numbers a page writes, as numbers (separators allowed), including tel: links. Graphics and style data are skipped. */
export function phoneNumbersIn(text: string): Set<string> {
  let t = text.replace(/<svg\b[\s\S]*?<\/svg>/gi, ' ').replace(/<style\b[\s\S]*?<\/style>/gi, ' ').replace(/\s(?:d|points|viewbox)\s*=\s*["'][^"']*["']/gi, ' ');
  try { t = decodeURIComponent(t); } catch { /* keep as is */ }
  const out = new Set<string>();
  for (const m of t.matchAll(PHONE_SHAPE)) out.add(`${m[1]}${m[2]}${m[3]}`);
  return out;
}

/** What the page shows of its phone numbers: visible text, tel: link targets and structured-data telephone values. Image, script and style URLs are left out. */
export function phoneEvidenceText(html: string): string {
  const markup = html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style|template)\b[\s\S]*?<\/\1>/gi, ' ');
  const tel = [...markup.matchAll(/(?<![\w.-])href\s*=\s*(?:["'](?:tel|callto):([^"']+)["']|(?:tel|callto):([^\s"'>]+))/gi)].map((m) => m[1] ?? m[2]);
  const structured = [...html.matchAll(/"telephone"\s*:\s*"([^"]+)"/gi)].map((m) => m[1]);
  const noscript = [...markup.matchAll(/<noscript\b[^>]*>([\s\S]*?)<\/noscript>/gi)].map((m) => visibleHtmlText(m[1]));
  return [visibleHtmlText(html), ...tel, ...structured, ...noscript].join('\n');
}

/** A phone is kept only when the page writes that number (digits, separators, or a tel: link). Digits scattered across the page do not count. */
export function isGroundedPhone(value: string, corpus: string): boolean {
  const digits = value.replace(/\D/g, '').slice(-10);
  if (digits.length < 10) return false;
  return phoneNumbersIn(corpus).has(digits);
}

export function isGroundedEmail(value: string, corpus: string): boolean {
  const v = value.trim().toLowerCase();
  return v.length > 0 && corpus.includes(v);
}

const PARAGRAPH_BREAK = 'zzparagraphzz';

function addressTokens(s: string): string[] {
  return s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * The text addresses are looked for in, as space-joined lower-case words. A blank line
 * in the markdown, and the gap between separate sources, end an address, so words
 * from two places on the page are never one run.
 */
export function addressSearchText(parts: Array<{ text: string; markdown?: boolean }>): string {
  return parts
    .map((p) => addressTokens(p.markdown ? p.text.replace(/\n\s*\n/g, ` ${PARAGRAPH_BREAK} `) : p.text).join(' '))
    .join(` ${PARAGRAPH_BREAK} `);
}

/** Each postal address in the page's JSON-LD, one address per PostalAddress object, as "street, city, state zip". */
export function structuredAddresses(html: string): string[] {
  const out: string[] = [];
  const visit = (node: unknown) => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!node || typeof node !== 'object') return;
    const o = node as Record<string, unknown>;
    if (typeof o.streetAddress === 'string') {
      const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
      const line = [str(o.streetAddress), str(o.addressLocality), `${str(o.addressRegion)} ${str(o.postalCode)}`.trim()].filter(Boolean).join(', ');
      if (line) out.push(line);
    }
    Object.values(o).forEach(visit);
  };
  for (const m of html.matchAll(/<script\b[^>]*ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { visit(JSON.parse(decodeEntities(m[1]))); } catch { /* not valid JSON */ }
  }
  return out;
}

/** A full street address: a street number, a street, a city, and a ZIP or a state. */
function addressHasShape(tokens: string[]): boolean {
  if (!/^\d/.test(tokens[0] ?? '')) return false;
  return tokens.length >= (/^\d{5}$/.test(tokens[tokens.length - 1] ?? '') ? 5 : 4);
}

/**
 * An address survives only as ONE address the page writes: its words appear next to
 * each other, in order, in the page text or in a single structured-data address. An
 * address stitched from parts of different ones is dropped. When the words differ
 * only in how they are written (a missing suite, "Street" for "St"), the page's own
 * address with the same number and ZIP and no other words is returned instead.
 */
export function groundAddress(value: string, searchText: string, pageAddresses: string[]): string | undefined {
  const line = value.replace(/\s+/g, ' ').trim();
  const tokens = addressTokens(line);
  if (!addressHasShape(tokens)) return undefined;
  if (` ${searchText} `.includes(` ${tokens.join(' ')} `)) return line;
  const zip = tokens.slice(1).find((t) => /^\d{5}$/.test(t));
  if (!zip) return undefined;
  const upToZip = tokens.slice(0, tokens.indexOf(zip, 1));
  return pageAddresses.find((a) => {
    const t = addressTokens(a);
    return t[0] === tokens[0] && t.includes(zip) && upToZip.every((w) => t.includes(w));
  });
}

/** A colour is kept only when the page's HTML or CSS writes it: as hex (3 or 6 digits) or as rgb(). */
export function isGroundedColor(value: string, corpus: string): boolean {
  const m = value.trim().toLowerCase().match(/^#?([0-9a-f]{3}|[0-9a-f]{6})$/);
  if (!m) return false;
  const hex = m[1];
  const full = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex;
  const short = full[0] === full[1] && full[2] === full[3] && full[4] === full[5] ? `${full[0]}${full[2]}${full[4]}` : null;
  const hexForms = [`#${full}`, ...(short ? [`#${short}`] : [])];
  if (hexForms.some((h) => new RegExp(`${h}(?![0-9a-f])`).test(corpus))) return true;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16));
  return new RegExp(`rgba?\\(\\s*${r}\\s*[, ]\\s*${g}\\s*[, ]\\s*${b}\\s*[,/) ]`).test(corpus);
}

const normFont = (s: string) => s.toLowerCase().replace(/["']/g, '').replace(/[+\s]+/g, ' ').trim();

/**
 * A font is kept only when the page's HTML or CSS declares it: in a font-family
 * value, a font custom property, or a Google or Bunny Fonts link. Words that merely
 * appear in the page's text do not make a font name.
 */
export function isDeclaredFont(value: string, html: string): boolean {
  const want = normFont(value);
  if (!want) return false;
  const declared = new Set<string>();
  const addList = (list: string) => { for (const t of list.split(',')) declared.add(normFont(t.replace(/!important/gi, ''))); };
  for (const m of html.matchAll(/font-family\s*:\s*([^;}\n]+)/gi)) addList(m[1]);
  for (const m of html.matchAll(/--[\w-]*font[\w-]*\s*:\s*([^;}\n]+)/gi)) addList(m[1]);
  for (const m of html.matchAll(/(?:fonts\.googleapis\.com|fonts\.bunny\.net)\/[^"'\s>]*/gi)) {
    for (const f of m[0].matchAll(/[?&]family=([^&"'\s]+)/g)) {
      for (const part of f[1].split('|')) {
        try { declared.add(normFont(decodeURIComponent(part.split(':')[0]))); } catch { /* skip */ }
      }
    }
  }
  return declared.has(want);
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®' };

export function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&([a-z]+);/gi, (m, n: string) => ENTITIES[n.toLowerCase()] ?? m);
}

/** The text a visitor reads in the HTML: no scripts, styles, comments, tags or attribute values (so no URLs). */
export function visibleHtmlText(html: string): string {
  return decodeEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  ).replace(/\s+/g, ' ');
}

/** Markdown as the page reads: link and image targets and bare URLs removed, link text kept. */
export function visibleMarkdownText(md: string): string {
  return md
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ');
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A place (city, region, state) is kept only when the page's visible text writes
 * it as a whole phrase, with a capital letter, outside any URL. Substrings of
 * other words ("york" in "yorkshire"), URL paths and script text do not count.
 */
export function isGroundedLocation(value: string, visibleText: string): boolean {
  const tokens = value.split(/[^a-z0-9]+/i).filter(Boolean);
  if (tokens.length === 0) return false;
  const re = new RegExp(`(^|[^a-z0-9])${tokens.map(escapeRe).join('[^a-z0-9]+')}(?![a-z0-9])`, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(visibleText)) !== null) {
    if (/[A-Z]/.test(visibleText[m.index + m[1].length])) return true;
  }
  return false;
}

const SUMMARY_STOPWORDS = new Set([
  'that', 'this', 'with', 'from', 'have', 'which', 'their', 'there', 'about', 'also', 'into', 'than', 'then',
  'them', 'they', 'will', 'your', 'ours', 'what', 'when', 'where', 'while', 'been', 'being', 'were', 'does',
  'such', 'both', 'each', 'more', 'most', 'other', 'some', 'only', 'over', 'very', 'including',
]);

function contentWords(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4 && !SUMMARY_STOPWORDS.has(w))
    .map((w) => (w.length > 4 ? w.replace(/s$/, '') : w));
}

/** A summary must be mostly the page's own words, in the page's own order. */
export const SUMMARY_WORD_SHARE = 0.7;
export const SUMMARY_PAIR_SHARE = 0.5;
export const SUMMARY_MIN_WORDS = 3;

/**
 * A summary is kept only when one stretch of the page's visible text backs the whole
 * of it: within a stretch of 3 times its length plus 12 content words (4+ letters,
 * stop words and plural "s" ignored), at least 70% of its content words appear and at
 * least half of its neighbouring content-word pairs appear next to each other. Words
 * or phrases gathered from different places on the page do not add up to a summary.
 */
export function isGroundedSummary(summary: string, visibleText: string): boolean {
  const mine = contentWords(summary);
  if (new Set(mine).size < SUMMARY_MIN_WORDS) return false;
  const myPairs: string[] = [];
  for (let i = 0; i + 1 < mine.length; i++) myPairs.push(`${mine[i]} ${mine[i + 1]}`);
  if (myPairs.length === 0) return false;
  const mySet = new Set(mine);
  const page = contentWords(visibleText);
  const size = mine.length * 3 + 12;
  for (let i = 0; i < page.length; i++) {
    if (!mySet.has(page[i])) continue;
    const window = page.slice(i, i + size);
    const inWindow = new Set(window);
    if (mine.filter((w) => inWindow.has(w)).length / mine.length < SUMMARY_WORD_SHARE) continue;
    const pairs = new Set<string>();
    for (let j = 0; j + 1 < window.length; j++) pairs.add(`${window[j]} ${window[j + 1]}`);
    if (myPairs.filter((p) => pairs.has(p)).length / myPairs.length >= SUMMARY_PAIR_SHARE) return true;
  }
  return false;
}

const ENGLISH_WORDS = new Set(['the', 'and', 'for', 'you', 'your', 'our', 'with', 'this', 'that', 'are', 'was', 'not', 'from', 'have', 'will', 'can', 'who', 'all', 'about', 'when', 'what', 'they', 'their', 'has', 'any', 'but', 'its', 'use', 'may', 'avoid']);
const OTHER_LANGUAGE_WORDS = new Set([
  'de', 'la', 'le', 'les', 'des', 'du', 'est', 'une', 'pas', 'que', 'qui', 'sans', 'pour', 'dans', 'sur', 'ne', 'ce', 'il', 'son', 'ou', 'et', 'aux', 'au', 'ses',
  'el', 'los', 'las', 'del', 'por', 'con', 'una', 'para', 'esto', 'este', 'esta', 'sin', 'al', 'en', 'se', 'es', 'su', 'lo',
  'der', 'die', 'das', 'und', 'ist', 'nicht', 'mit', 'ein', 'eine', 'von', 'zu', 'den', 'dem', 'auf', 'fur',
  'di', 'che', 'il', 'per', 'non', 'uno', 'della', 'delle', 'um', 'uma', 'os', 'em', 'nao', 'com',
]);

/**
 * Visible-text length counting only text written in the page's own language. A page
 * can carry the same notice in several languages (example.com adds Arabic, Chinese,
 * French, Russian and Spanish copies by script); those translations are not a body
 * of business content, so they do not make a one-sentence page look substantial.
 */
export function nativeLanguageLength(visibleText: string): number {
  let total = 0;
  for (const segment of visibleText.split(/\n+|(?<=[.!?\u3002])\s+/)) {
    const text = segment.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const letters = text.match(/\p{L}/gu) ?? [];
    const nonLatin = letters.filter((c) => !/\p{Script=Latin}/u.test(c)).length;
    if (letters.length > 0 && nonLatin / letters.length > 0.3) continue;
    const tokens = text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').split(/[^a-z]+/).filter(Boolean);
    const english = tokens.filter((t) => ENGLISH_WORDS.has(t)).length;
    const other = tokens.filter((t) => OTHER_LANGUAGE_WORDS.has(t)).length;
    if (other >= 2 && other > english) continue;
    total += text.length;
  }
  return total;
}

/**
 * A page can back a summary only when it has a body beyond that summary: its
 * visible text (link targets excluded) is at least THIN_PAGE_CHARS long and the
 * summary is at most 40% of it. A page that is one sentence long has no
 * business description to summarise, only that sentence. A paragraph lifted
 * from the page as it is passes `''` as the summary, so only the length test applies.
 */
export const SUMMARY_MAX_PAGE_SHARE = 0.4;
export function pageHasBodyBeyond(summary: string, visibleText: string): boolean {
  const page = nativeLanguageLength(visibleText);
  return page >= THIN_PAGE_CHARS && summary.trim().length <= page * SUMMARY_MAX_PAGE_SHARE;
}

const US_STATES = 'AL|AK|AZ|AR|CA|CO|CT|DE|DC|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY';

const NOT_A_STREET_NUMBER_AFTER = new Set([
  'suite', 'ste', 'unit', 'apt', 'apartment', 'floor', 'fl', 'room', 'rm', 'bldg', 'building', 'no',
  'n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw', 'north', 'south', 'east', 'west',
  'highway', 'hwy', 'route', 'rte', 'rt', 'road', 'rd', 'cr', 'sr', 'us', 'fm', 'state', 'county', 'interstate',
]);

/**
 * A match can begin with stray numbers from the text before the address ("5000 at No.
 * 1,459 Offices Melbourne 927 E New Haven Ave ..."). The address starts at its own
 * number: the last number that can start the whole address. A number after "Suite",
 * a direction or "Highway" belongs to the street, not to a new address.
 */
function withoutLeadingNoise(line: string, anchored: RegExp): string {
  let best = line;
  for (const m of line.matchAll(/(?<![\w#-])\d{1,5}(?:-\d{1,5})?\s+(?:\d+(?:st|nd|rd|th)|[A-Za-z])/g)) {
    if (!m.index) continue;
    const prev = line.slice(0, m.index).trim().split(' ').pop()?.toLowerCase().replace(/[.,]/g, '') ?? '';
    if (NOT_A_STREET_NUMBER_AFTER.has(prev)) continue;
    const candidate = line.slice(m.index);
    if (anchored.test(candidate)) best = candidate;
  }
  return best;
}

/**
 * Street addresses the page writes out in full (number, street, city, state, ZIP).
 * Read from the page text, so each one is on the page by construction. One entry
 * per street number and ZIP, in the order the page gives them.
 */
export function extractStreetAddresses(visibleText: string): string[] {
  const re = new RegExp(
    `(?<![\\w-])(?!\\d{3}-\\d{4}(?!\\d))\\d{1,5}(?:-\\d{1,5})?\\s+(?:\\d+(?:st|nd|rd|th)|[A-Za-z][A-Za-z.'-]*)(?:(?!##| - )[A-Za-z0-9 .,'#&-]){2,70}?,?\\s+(?:${US_STATES}|New York)\\.?,?\\s+\\d{5}(?:-\\d{4})?(?!\\d)`,
    'g',
  );
  const anchored = new RegExp(`^${re.source}$`);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of visibleText.replace(/\s+/g, ' ').matchAll(re)) {
    const line = withoutLeadingNoise(m[0].trim(), anchored);
    const key = `${line.match(/^\d+/)?.[0]}|${line.match(/(\d{5})(?:-\d{4})?$/)?.[1]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(line);
  }
  return out;
}

const officeZip = (a: string) => a.match(/(\d{5})(?:-\d{4})?\s*$/)?.[1];

const OFFICE_WORD: Record<string, string> = {
  street: 'st', avenue: 'ave', boulevard: 'blvd', drive: 'dr', road: 'rd', lane: 'ln', court: 'ct', place: 'pl',
  parkway: 'pkwy', highway: 'hwy', terrace: 'ter', circle: 'cir', trail: 'trl', square: 'sq', wy: 'way', expressway: 'expy',
  north: 'n', south: 's', east: 'e', west: 'w', northeast: 'ne', northwest: 'nw', southeast: 'se', southwest: 'sw',
  extension: 'ext', mt: 'mount',
  '1st': 'first', '2nd': 'second', '3rd': 'third', '4th': 'fourth', '5th': 'fifth', '6th': 'sixth', '7th': 'seventh', '8th': 'eighth', '9th': 'ninth', '10th': 'tenth',
};
const OFFICE_SUFFIX = new Set(['st', 'ave', 'blvd', 'dr', 'rd', 'ln', 'ct', 'pl', 'pkwy', 'hwy', 'ter', 'cir', 'trl', 'sq', 'way', 'expy', 'loop', 'pike', 'row', 'plz', 'plaza']);
const OFFICE_POST = new Set(['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw', 'ext']);
const OFFICE_UNIT = new Set(['suite', 'ste', 'unit', 'apt', 'floor', 'fl', 'room', 'rm', '#']);
const OFFICE_NUMBER = /^\d+[a-z]?$/;
const officeTokens = (s: string) => {
  const t = (s.toLowerCase().replace(/#/g, ' # ').match(/[a-z0-9#]+/g) ?? []).map((w) => OFFICE_WORD[w] ?? w);
  return t.filter((w, i) => !(w === 'hwy' && t[i - 1] === 'us'));
};

interface OfficeStreet { num: string; core: string; suffix: string; post: string; used: number }

/** The street number, street name, street-type suffix and trailing directional or "Ext" of a line ("100 N Main Street S, Suite 2" gives 100 / "n main" / "st" / "s"). */
function officeStreet(a: string): OfficeStreet | undefined {
  const t = officeTokens(a.split(',')[0]);
  const unit = t.findIndex((w) => OFFICE_UNIT.has(w));
  const head = unit < 0 ? t : t.slice(0, unit);
  const words = head.slice(1);
  if (!OFFICE_NUMBER.test(head[0] ?? '') || words.length === 0) return undefined;
  let at = -1;
  for (let i = words.length - 1; i >= 1; i--) {
    if (!OFFICE_SUFFIX.has(words[i])) continue;
    if (words[i] === 'st' && words.slice(0, i).every((w) => OFFICE_POST.has(w))) continue;
    at = i;
    break;
  }
  if (at < 0) return { num: head[0], core: words.join(' '), suffix: '', post: '', used: head.length };
  const core = words.slice(0, at);
  let j = at + 1;
  if ((words[at] === 'rd' || words[at] === 'hwy') && OFFICE_NUMBER.test(words[j] ?? '')) core.push(words[j++]);
  const post: string[] = [];
  while (j < words.length && OFFICE_POST.has(words[j])) post.push(words[j++]);
  return { num: head[0], core: core.join(' '), suffix: words[at], post: post.join(' '), used: 1 + j };
}

/** The city and state a line names ("... Anderson, IN 46013" gives "anderson|IN"). */
function officeCity(a: string): string | undefined {
  const m = a.trim().match(/^(.*?)[,\s]+([A-Z]{2})\.?[,\s]*(?:\d{5}(?:-\d{4})?)?\s*$/);
  if (!m) return undefined;
  let city: string[];
  if (m[1].includes(',')) city = officeTokens(m[1].slice(m[1].lastIndexOf(',') + 1));
  else {
    const rest = officeTokens(m[1]).slice(officeStreet(a)?.used ?? 1);
    const unit = rest.findIndex((w) => OFFICE_UNIT.has(w));
    city = unit < 0 ? rest : rest.slice(unit + 2);
  }
  const name = city.filter((w) => /^[a-z]+$/.test(w)).join(' ');
  return name ? `${name}|${m[2]}` : undefined;
}

/** A line with no suffix and no comma before the city has the city in its street name; the other line's city is taken off its end. */
function withoutCity(s: OfficeStreet, other: string): OfficeStreet {
  const city = officeCity(other)?.split('|')[0];
  return !s.suffix && city && s.core.endsWith(` ${city}`) ? { ...s, core: s.core.slice(0, -city.length - 1) } : s;
}

/**
 * Two lines are one office when the street number, the street name, the street-type suffix (or its absence on one line) and any trailing directional agree,
 * and the ZIP agrees or, when a line has no ZIP, the whole city and the state agree.
 */
function sameOffice(a: string, b: string): boolean {
  if (a === b) return true;
  let sa = officeStreet(a);
  let sb = officeStreet(b);
  if (!sa || !sb) return false;
  if (sa.core !== sb.core) {
    sa = withoutCity(sa, b);
    sb = withoutCity(sb, a);
  }
  if (sa.num !== sb.num || sa.core !== sb.core || sa.post !== sb.post) return false;
  if (sa.suffix && sb.suffix && sa.suffix !== sb.suffix) return false;
  const za = officeZip(a);
  const zb = officeZip(b);
  if (za && zb) return za === zb;
  const ca = officeCity(a);
  return !!ca && ca === officeCity(b);
}

/** The office list with each office once; of two lines for one office, the one with a ZIP is kept, in the first line's place. */
export function dedupeOfficeAddresses(addresses: readonly string[]): string[] {
  const out: string[] = [];
  for (const a of addresses) {
    const i = out.findIndex((o) => sameOffice(o, a));
    if (i < 0) out.push(a);
    else if (!officeZip(out[i]) && officeZip(a)) out[i] = a;
  }
  return out;
}

const GENERATOR_PLATFORMS: Array<[RegExp, string]> = [
  [/wordpress/i, 'WordPress'],
  [/wix\.com/i, 'Wix'],
  [/squarespace/i, 'Squarespace'],
  [/shopify/i, 'Shopify'],
  [/webflow/i, 'Webflow'],
  [/joomla/i, 'Joomla'],
  [/drupal/i, 'Drupal'],
];

const SOURCE_PLATFORMS: Array<[RegExp, string]> = [
  [/\/wp-(?:content|includes|json)\//i, 'WordPress'],
  [/(?:static\.wixstatic\.com|static\.parastorage\.com)/i, 'Wix'],
  [/(?:static1\.squarespace\.com|images\.squarespace-cdn\.com|sqspcdn\.com)/i, 'Squarespace'],
  [/cdn\.shopify\.com/i, 'Shopify'],
  [/(?:assets\.website-files\.com|cdn\.prod\.website-files\.com)|\bdata-wf-page=/i, 'Webflow'],
  [/\/sites\/default\/files\/|Drupal\.settings/i, 'Drupal'],
  [/\/media\/jui\/|\/components\/com_/i, 'Joomla'],
];

/**
 * The platform, only from what the page source shows: a generator meta tag, or an
 * asset path that belongs to one platform. The extraction model's guess never counts.
 */
export function detectPlatform(sourceText: string): string | undefined {
  const metas = sourceText.match(/<meta\b[^>]*>/gi) ?? [];
  for (const tag of metas) {
    if (!/\bname\s*=\s*["']generator["']/i.test(tag)) continue;
    const content = tag.match(/\bcontent\s*=\s*["']([^"']*)["']/i)?.[1] ?? '';
    for (const [re, name] of GENERATOR_PLATFORMS) if (re.test(content)) return name;
  }
  for (const [re, name] of SOURCE_PLATFORMS) if (re.test(sourceText)) return name;
  return undefined;
}
