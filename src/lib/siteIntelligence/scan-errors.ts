// =============================================================
// Scan failure classes — the real cause, in words the client can use
// =============================================================
//
// A failed scan used to collapse to one line ("It may be unreachable, blocked,
// or have no readable content") whatever actually happened, so a dead
// scanner endpoint read as the client's own website being broken. Each
// failure now carries a class. `message` (what the client sees) never names
// a vendor, status code or key; `staffDetail` keeps the precise cause for the
// server log and the record's evidence, where staff look.

export type ScanFailureClass =
  | 'scanner_unavailable'
  | 'scanner_account'
  | 'site_unreachable'
  | 'no_content'
  | 'timeout'
  | 'invalid_address';

const SCANNER_DOWN =
  "Our website scanner isn't available right now. You can continue manually and fill these in yourself.";

/** Shown when the browser could not get a usable answer from our own server (offline, gateway error). */
export const SCAN_CONNECTION_MESSAGE =
  "We couldn't check on the scan just now. Check your connection and try again, or continue manually and fill these in yourself.";

export function clientMessageFor(cls: ScanFailureClass, host?: string): string {
  switch (cls) {
    case 'scanner_unavailable':
    case 'scanner_account':
      return SCANNER_DOWN;
    case 'site_unreachable':
      return `We couldn't reach ${host || 'that website'}. Check the address, or continue manually.`;
    case 'no_content':
      return "We couldn't extract usable information from this website. It may be blocking our scanner or have no readable content. You can continue manually and fill these in yourself.";
    case 'timeout':
      return 'The scan took too long to finish. You can try again, or continue manually and fill these in yourself.';
    case 'invalid_address':
      return "That doesn't look like a website address. Check it and try again, or continue manually.";
  }
}

export class ScanError extends Error {
  readonly cls: ScanFailureClass;
  readonly staffDetail: string;

  constructor(cls: ScanFailureClass, staffDetail: string, host?: string) {
    super(clientMessageFor(cls, host));
    this.name = 'ScanError';
    this.cls = cls;
    this.staffDetail = staffDetail;
  }
}

const TARGET_SITE_FAILED =
  /ERR_NAME_NOT_RESOLVED|ERR_CONNECTION|ERR_CERT|ERR_SSL|ERR_TUNNEL|ERR_ADDRESS|net::ERR|ENOTFOUND|getaddrinfo|dns|failing to load|could not resolve|resolution error|SITE_ERROR|unreachable|not reachable|site can.?t be reached|ssl/i;
const UNSUPPORTED_SITE = /UNSUPPORTED_SITE|do not support this site/i;

interface FirecrawlErrorBody {
  code?: unknown;
  error?: unknown;
}

function parseBody(text: string): { code: string; error: string } {
  try {
    const j = JSON.parse(text) as FirecrawlErrorBody;
    return {
      code: typeof j.code === 'string' ? j.code : '',
      error: typeof j.error === 'string' ? j.error : text,
    };
  } catch {
    return { code: '', error: text };
  }
}

/** Classify a non-2xx Firecrawl answer. `endpoint` is e.g. "POST /v2/map". */
export function classifyFirecrawlHttp(
  endpoint: string,
  status: number,
  bodyText: string,
  host?: string,
): ScanError {
  const { code, error } = parseBody(bodyText);
  const detail = `Firecrawl ${endpoint} -> HTTP ${status}${code ? ` ${code}` : ''}: ${error}`.slice(0, 400);
  const blob = `${code} ${error}`;

  if (status === 401 || status === 402 || status === 403 || status === 429) {
    if (status === 403 && UNSUPPORTED_SITE.test(blob)) return new ScanError('no_content', detail, host);
    return new ScanError('scanner_account', detail, host);
  }
  if (status === 400 && /invalid url/i.test(blob)) return new ScanError('invalid_address', detail, host);
  if (status === 408 || status === 504) return new ScanError('timeout', detail, host);
  if (status >= 500 && TARGET_SITE_FAILED.test(blob)) return new ScanError('site_unreachable', detail, host);
  // 404, 410 / ENDPOINT_REMOVED, 5xx, and a 4xx that means our own request was wrong.
  return new ScanError('scanner_unavailable', detail, host);
}

/**
 * Classify an HTTP 200 whose body says success=false. Firecrawl reports a
 * site it could not load (no such domain, refused connection, bad certificate)
 * this way, so the body's own error text decides the cause.
 */
export function classifyFirecrawlFailureBody(endpoint: string, body: unknown, host?: string): ScanError {
  const b = (body && typeof body === 'object' ? body : {}) as { code?: unknown; error?: unknown; message?: unknown };
  const code = typeof b.code === 'string' ? b.code : '';
  const error = typeof b.error === 'string' ? b.error : typeof b.message === 'string' ? b.message : '';
  const detail = `Firecrawl ${endpoint} -> HTTP 200 with success=false${code ? ` ${code}` : ''}${error ? `: ${error}` : ''}`.slice(0, 400);
  const blob = `${code} ${error}`;
  if (UNSUPPORTED_SITE.test(blob)) return new ScanError('no_content', detail, host);
  if (TARGET_SITE_FAILED.test(blob)) return new ScanError('site_unreachable', detail, host);
  if (/timeout|timed out/i.test(blob)) return new ScanError('timeout', detail, host);
  return new ScanError('scanner_unavailable', detail, host);
}

/** Classify a thrown fetch error (abort = our timeout; anything else = network). */
export function classifyFetchFailure(endpoint: string, err: unknown, host?: string): ScanError {
  if (err instanceof ScanError) return err;
  const name = err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : String(err);
  if (name === 'AbortError' || name === 'TimeoutError') {
    return new ScanError('timeout', `Firecrawl ${endpoint} -> no answer before our time limit (${msg})`, host);
  }
  return new ScanError('scanner_unavailable', `Firecrawl ${endpoint} -> network failure: ${msg}`.slice(0, 400), host);
}

/**
 * What a failed record stores. `error` is read back by the client's status
 * poll, so it is only the class's client-safe message; the precise cause
 * goes into `evidence`, which the client never receives.
 */
export function failureRecordFields(
  err: unknown,
  websiteUrl: string,
  host?: string,
): { cls: ScanFailureClass; staffDetail: string; error: string; evidence: { source_url: string; excerpt: string }[] } {
  const scanErr = toScanError(err, host);
  const evidence: { source_url: string; excerpt: string }[] = [];
  try {
    evidence.push({
      source_url: new URL(websiteUrl).href,
      excerpt: `Scan failed [${scanErr.cls}]: ${scanErr.staffDetail}`.slice(0, 500),
    });
  } catch {
    // An unparseable address has no source_url to cite; the server log has the detail.
  }
  return { cls: scanErr.cls, staffDetail: scanErr.staffDetail, error: scanErr.message, evidence };
}

/** Anything that is not already a ScanError is our bug, not the client's: say so plainly. */
export function toScanError(err: unknown, host?: string): ScanError {
  if (err instanceof ScanError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  return new ScanError('scanner_unavailable', `unexpected: ${msg}`.slice(0, 400), host);
}
