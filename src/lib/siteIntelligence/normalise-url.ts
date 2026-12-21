// =============================================================
// normaliseScanUrl — one canonical form for a client-typed website
// =============================================================
//
// The public analyze route and runSiteAnalysis both need the same answer to
// "what URL do we scan, and is it even a website address?". Rules:
//   - trim; reject empty, and reject whitespace anywhere inside
//   - no scheme -> https://; http:// is accepted as given (Firecrawl follows
//     the redirect to https); any other scheme is rejected
//   - lowercase the host only; keep the path and query as typed
//   - strip a trailing dot from the host ("example.com." -> "example.com")
//   - the host must be dotted with a TLD of 2+ letters-or-digits
// Pure and dependency-free so it can be unit tested without the server stack.

export type NormalisedScanUrl =
  | { ok: true; url: string; host: string }
  | { ok: false; reason: 'empty' | 'whitespace' | 'scheme' | 'host' };

/** The 400 message both analyze routes return for an address that is not a website. */
export const INVALID_ADDRESS_MESSAGE =
  'Please enter a valid website address (for example example.com), or continue manually.';

const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

export function normaliseScanUrl(input: string | null | undefined): NormalisedScanUrl {
  if (typeof input !== 'string') return { ok: false, reason: 'empty' };
  const trimmed = input.trim();
  if (!trimmed) return { ok: false, reason: 'empty' };
  if (/\s/.test(trimmed)) return { ok: false, reason: 'whitespace' };

  const withScheme = HAS_SCHEME.test(trimmed) ? trimmed : `https://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return { ok: false, reason: 'host' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'scheme' };
  }

  const host = parsed.hostname.replace(/\.+$/, '').toLowerCase();
  const labels = host.split('.');
  if (labels.length < 2 || labels.some((l) => l.length === 0)) {
    return { ok: false, reason: 'host' };
  }
  if (!/^[a-z0-9-]{2,}$/.test(labels[labels.length - 1])) {
    return { ok: false, reason: 'host' };
  }

  parsed.hostname = host;
  const path = parsed.pathname === '/' ? '' : parsed.pathname;
  const url = `${parsed.protocol}//${parsed.host}${path}${parsed.search}`;
  return { ok: true, url, host };
}
