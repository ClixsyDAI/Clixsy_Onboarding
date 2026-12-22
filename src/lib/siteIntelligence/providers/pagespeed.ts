import type { SiteIntelligenceProvider, ProviderResult } from './types';
import { getPageSpeedKey } from '../config';
import type { PageSpeedFailureReason } from '../pagespeed-message';

interface PSIResponse {
  lighthouseResult?: {
    categories?: {
      performance?: { score: number };
      accessibility?: { score: number };
      seo?: { score: number };
      'best-practices'?: { score: number };
    };
    audits?: {
      'largest-contentful-paint'?: { numericValue: number };
      'first-input-delay'?: { numericValue: number };
      'cumulative-layout-shift'?: { numericValue: number };
    };
  };
}

// Of 16 recorded PageSpeed failures, 15 were the old 45 s abort (a mobile
// Lighthouse run on a heavy site takes longer) and 1 was an HTTP 500 from
// Google. The scan's other calls end by about 70 s and the wizard waits 90 s,
// after the 8 s DNS check, so the run gets the whole window and a 429 or 5xx
// is retried once while time remains.
export const PAGESPEED_BUDGET_MS = 72_000;
const RETRY_MIN_REMAINING_MS = 25_000;
const RETRY_PAUSE_MS = 2_000;

export class PageSpeedError extends Error {
  readonly reason: PageSpeedFailureReason;

  constructor(reason: PageSpeedFailureReason, message: string) {
    super(message);
    this.name = 'PageSpeedError';
    this.reason = reason;
  }
}

export function pageSpeedFailureReason(err: unknown): PageSpeedFailureReason {
  if (err instanceof PageSpeedError) return err.reason;
  const e = err as { name?: unknown; message?: unknown } | null;
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return 'timeout';
  if (e?.name === 'TypeError' && /fetch failed/i.test(String(e.message))) return 'network';
  return 'unknown';
}

async function fetchPageSpeed(endpoint: string, timeoutMs: number): Promise<Response> {
  try {
    return await fetch(endpoint, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const reason = pageSpeedFailureReason(err);
    throw new PageSpeedError(
      reason === 'unknown' ? 'network' : reason,
      reason === 'timeout' ? 'PageSpeed Insights timed out' : `PageSpeed Insights could not be reached: ${String((err as Error)?.message ?? err)}`,
    );
  }
}

export class PageSpeedProvider implements SiteIntelligenceProvider {
  name = 'pagespeed';

  async run(websiteUrl: string): Promise<ProviderResult> {
    let key: string;
    try {
      key = getPageSpeedKey();
    } catch (err) {
      throw new PageSpeedError('not_configured', String((err as Error).message));
    }
    const encoded = encodeURIComponent(websiteUrl);

    const endpoint = `https://www.googleapis.com/pagespeedonline/v5/runPagespeed?url=${encoded}&key=${encodeURIComponent(key)}&category=performance&category=accessibility&category=seo&category=best-practices&strategy=mobile`;
    const deadline = Date.now() + PAGESPEED_BUDGET_MS;
    let res = await fetchPageSpeed(endpoint, PAGESPEED_BUDGET_MS);
    if ((res.status === 429 || res.status >= 500) && deadline - Date.now() >= RETRY_MIN_REMAINING_MS) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
      res = await fetchPageSpeed(endpoint, Math.max(1_000, deadline - Date.now()));
    }

    if (!res.ok) {
      throw new PageSpeedError(res.status === 429 ? 'rate_limit' : 'api_error', `PageSpeed Insights API failed (${res.status})`);
    }

    const data = await res.json() as PSIResponse;
    const cats = data.lighthouseResult?.categories;
    const audits = data.lighthouseResult?.audits;

    return {
      metrics: {
        performance_score: cats?.performance?.score ? Math.round(cats.performance.score * 100) : undefined,
        accessibility_score: cats?.accessibility?.score ? Math.round(cats.accessibility.score * 100) : undefined,
        seo_score: cats?.seo?.score ? Math.round(cats.seo.score * 100) : undefined,
        best_practices_score: cats?.['best-practices']?.score ? Math.round(cats['best-practices'].score * 100) : undefined,
        lcp_ms: audits?.['largest-contentful-paint']?.numericValue,
        cls: audits?.['cumulative-layout-shift']?.numericValue,
      },
      evidence: [{
        source_url: websiteUrl,
        excerpt: `PageSpeed Insights mobile analysis`,
      }],
    };
  }
}
