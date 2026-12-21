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

export function isGroundedPhone(value: string, corpus: string): boolean {
  const digits = value.replace(/\D/g, '').slice(-10);
  if (digits.length < 7) return false;
  return corpus.replace(/\D/g, '').includes(digits);
}

export function isGroundedEmail(value: string, corpus: string): boolean {
  const v = value.trim().toLowerCase();
  return v.length > 0 && corpus.includes(v);
}

/** The street line (text before the first comma) must be on the page. */
export function isGroundedAddress(value: string, corpus: string): boolean {
  const street = value.split(',')[0] ?? '';
  const tokens = street.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return tokens.length > 0 && tokens.every((t) => corpus.includes(t));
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
