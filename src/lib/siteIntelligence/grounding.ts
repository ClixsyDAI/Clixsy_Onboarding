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
