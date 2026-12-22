import { DatabaseError, isDatabaseFailure, isNoRowError } from '@/lib/supabase/db-failure';
import { pageSpeedFailureReason } from './providers/pagespeed';
import type { PageSpeedFailureReason } from './pagespeed-message';
import {
  createServiceRoleClient,
  logSupabaseFailure,
  normaliseAuditFault,
  SUPABASE_READ_FAILURE_TAG,
  SUPABASE_READ_TIMEOUT_MS_AFTER,
} from '@/lib/supabase/server';
import { hasFirecrawlKey, hasWappalyzerKey, hasBuiltWithKey, hasPageSpeedKey } from './config';
import type { SiteIntelligenceProvider, ProviderResult } from './providers/types';
import type { Branding, SiteInsights, TechStack, Metrics, Evidence, SiteIntelligenceRecord } from './schemas';
import { siteInsightsSchema, brandingSchema, techStackSchema, metricsSchema } from './schemas';
import { buildPrefillMap } from './field-mapping';
import { buildQuestionOverrides } from './question-overrides';
import { normaliseScanUrl } from './normalise-url';
import { hostResolves } from './reachability';
import { ScanError, failureRecordFields, toScanError } from './scan-errors';

function extractDomain(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url.replace(/^https?:\/\//, '').split('/')[0];
  }
}

function normalizeUrl(url: string): string {
  const n = normaliseScanUrl(url);
  if (n.ok) return n.url;
  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    url = 'https://' + url;
  }
  return url;
}

/**
 * Canonical form for idempotency comparison: scheme-prefixed, trailing
 * slashes stripped, lowercased. This is the key both analyze routes use
 * to decide whether an existing scan covers the same URL — it must match
 * on both sides regardless of how the caller cased or slash-terminated
 * the input. (The stored `website_url` keeps its original case via
 * normalizeUrl; this is only for comparison, never for storage.)
 */
export function canonicalUrl(url: string): string {
  return normalizeUrl(url.trim()).replace(/\/+$/, '').toLowerCase();
}

const REUSABLE_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'queued',
  'running',
]);

/**
 * Dedup helper shared by the public + admin analyze routes. Given the
 * record currently linked to a session (its `site_intelligence_id`) and
 * the URL the caller wants to analyze, decide whether that linked record
 * can be REUSED instead of paying for a fresh scan.
 *
 * Reusable when the linked record covers the same canonical URL AND is
 * either completed (return it) or still in-flight — queued/running —
 * (attach/resume rather than start a duplicate). A terminal `failed`
 * record is NOT reusable: it should be retried with a new record.
 *
 * Returns null when there's nothing safe to reuse (no link, different
 * URL, missing record, or failed) so the caller starts a new scan.
 */
export async function findReusableScan(
  linkedRecordId: string | null | undefined,
  websiteUrl: string,
  /**
   * Threaded from the analyze route's `withDeadline`. Optional so the other
   * callers are unchanged; when present the underlying read is genuinely
   * CANCELLED at the deadline rather than merely abandoned.
   */
  opts?: { signal?: AbortSignal },
): Promise<{ recordId: string; status: SiteIntelligenceRecord['status'] } | null> {
  if (!linkedRecordId) return null;
  const existing = await getSiteIntelligence(linkedRecordId, { ...opts, failOnError: true });
  if (!existing) return null;
  if (!REUSABLE_STATUSES.has(existing.status)) return null;
  if (canonicalUrl(existing.website_url) !== canonicalUrl(websiteUrl)) return null;
  return { recordId: existing.id, status: existing.status };
}

/** Resolve a session's currently-linked site-intelligence record id. */
export async function getSessionScanLink(
  sessionId: string,
): Promise<string | null> {
  const supabase = createServiceRoleClient();
  const { data, error } = await supabase
    .from('onboarding_sessions')
    .select('site_intelligence_id')
    .eq('id', sessionId)
    .single();
  if (error && !isNoRowError(error)) {
    throw new DatabaseError(`session scan link read failed: ${error.code || 'no code'} ${error.message}`);
  }
  return data?.site_intelligence_id ?? null;
}

/**
 * Eagerly point a session at an in-flight scan record so a reload (or a
 * second analyze click) can DISCOVER it and resume/dedup instead of
 * starting a duplicate. Unlike linkSiteIntelligenceToSession, this sets
 * ONLY the FK — no snapshots — because the record isn't completed yet.
 *
 * The bug-#2 invariant is preserved: we never clobber a still-good
 * COMPLETED link. We attach only when the prior link is empty or points
 * at a non-completed (queued/running/failed) record — i.e. there is no
 * good prefill data to lose. When the prior link is completed, we skip
 * (the new scan runs unlinked and link-on-completion swaps it in only if
 * it succeeds, exactly as the re-analyze path did before).
 */
export async function attachPendingScanToSession(
  sessionId: string,
  recordId: string,
  priorLinkedId: string | null | undefined,
): Promise<void> {
  if (priorLinkedId) {
    const prior = await getSiteIntelligence(priorLinkedId, { failOnError: true });
    if (prior && prior.status === 'completed') return; // preserve good data
  }
  const supabase = createServiceRoleClient();
  const { error } = await supabase
    .from('onboarding_sessions')
    .update({ site_intelligence_id: recordId })
    .eq('id', sessionId);
  if (error) {
    throw new DatabaseError(`Failed to attach the pending scan to the session: ${error.message}`);
  }
}

function mergeProviderResults(results: ProviderResult[]): {
  branding: Branding;
  insights: SiteInsights;
  techStack: TechStack;
  metrics: Metrics;
  evidence: Evidence[];
} {
  let branding: Partial<Branding> = {};
  const insights: Partial<SiteInsights> = {};
  const techStack: Partial<TechStack> = {};
  let metrics: Partial<Metrics> = {};
  const evidence: Evidence[] = [];

  for (const result of results) {
    if (result.branding) {
      branding = { ...branding, ...result.branding };
      // Merge arrays instead of overwriting
      if (result.branding.colors?.length) {
        branding.colors = [...new Set([...(branding.colors || []), ...result.branding.colors])];
      }
      if (result.branding.fonts?.length) {
        branding.fonts = [...new Set([...(branding.fonts || []), ...result.branding.fonts])];
      }
    }

    if (result.insights) {
      // For object fields, prefer first non-empty value
      if (result.insights.brand_name && !insights.brand_name) {
        insights.brand_name = result.insights.brand_name;
      }
      if (result.insights.business_summary && !insights.business_summary) {
        insights.business_summary = result.insights.business_summary;
      }
      // Merge arrays
      if (result.insights.primary_services?.length) {
        insights.primary_services = [
          ...(insights.primary_services || []),
          ...result.insights.primary_services,
        ];
      }
      if (result.insights.secondary_services?.length) {
        insights.secondary_services = [
          ...(insights.secondary_services || []),
          ...result.insights.secondary_services,
        ];
      }
      if (result.insights.primary_locations?.length) {
        insights.primary_locations = [
          ...(insights.primary_locations || []),
          ...result.insights.primary_locations,
        ];
      }
      if (result.insights.secondary_locations?.length) {
        insights.secondary_locations = [
          ...(insights.secondary_locations || []),
          ...result.insights.secondary_locations,
        ];
      }
      if (result.insights.contact_public && !insights.contact_public) {
        insights.contact_public = result.insights.contact_public;
      }
      if (result.insights.social_links?.length) {
        insights.social_links = [
          ...(insights.social_links || []),
          ...result.insights.social_links,
        ];
      }
      if (result.insights.key_pages?.length) {
        insights.key_pages = [
          ...(insights.key_pages || []),
          ...result.insights.key_pages,
        ];
      }
    }

    if (result.tech_stack) {
      // Prefer first non-empty value for scalars
      if (result.tech_stack.cms && !techStack.cms) techStack.cms = result.tech_stack.cms;
      if (result.tech_stack.ecommerce && !techStack.ecommerce) techStack.ecommerce = result.tech_stack.ecommerce;
      if (result.tech_stack.hosting && !techStack.hosting) techStack.hosting = result.tech_stack.hosting;
      // Merge arrays
      if (result.tech_stack.analytics?.length) {
        techStack.analytics = [...new Set([...(techStack.analytics || []), ...result.tech_stack.analytics])];
      }
      if (result.tech_stack.frameworks?.length) {
        techStack.frameworks = [...new Set([...(techStack.frameworks || []), ...result.tech_stack.frameworks])];
      }
      if (result.tech_stack.other?.length) {
        techStack.other = [...new Set([...(techStack.other || []), ...result.tech_stack.other])];
      }
    }

    if (result.metrics) {
      metrics = { ...metrics, ...result.metrics };
    }

    evidence.push(...result.evidence);
  }

  // Parse through Zod to fill defaults
  return {
    branding: brandingSchema.parse(branding),
    insights: siteInsightsSchema.parse(insights),
    techStack: techStackSchema.parse(techStack),
    metrics: metricsSchema.parse(metrics),
    evidence,
  };
}

// =============================================
// Create a site intelligence record
// =============================================

export async function createSiteIntelligenceRecord(websiteUrl: string): Promise<string> {
  const supabase = createServiceRoleClient();
  const url = normalizeUrl(websiteUrl);
  const domain = extractDomain(url);

  const { data, error } = await supabase
    .from('onboarding_site_intelligence')
    .insert({
      website_url: url,
      domain,
      status: 'queued',
    })
    .select('id')
    .single();

  if (error || !data) {
    throw new DatabaseError(`Failed to create site intelligence record: ${error?.message}`);
  }

  return data.id;
}

// =============================================
// Scan record writes (background path)
// =============================================

const SCAN_SAVE_FAILED_MESSAGE = 'The scan finished but its results could not be saved. Please run the scan again.';
const SCAN_START_FAILED_MESSAGE = 'The scan could not be started. Please try again.';

/**
 * Write to a scan record from a background path. Reads the result, retries
 * once, and logs at error level with the record id when both attempts fail, so
 * a refused write is never silent. Resolves true when a write landed.
 */
async function writeScanRecord(recordId: string, patch: Record<string, unknown>, what: string): Promise<boolean> {
  let lastError = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const { error } = await createServiceRoleClient()
        .from('onboarding_site_intelligence')
        .update(patch)
        .eq('id', recordId);
      if (!error) return true;
      lastError = `${error.code || 'no code'} ${error.message}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  console.error(`[runSiteAnalysis] ${what} write failed twice for scan record ${recordId}: ${lastError}`);
  return false;
}

/** Mark a scan record that will never run as failed, so nothing waits on it. */
export async function markScanRecordFailed(recordId: string): Promise<void> {
  await writeScanRecord(
    recordId,
    { status: 'failed', completed_at: new Date().toISOString(), error: SCAN_START_FAILED_MESSAGE },
    'failed (scan not started)',
  );
}

// =============================================
// Run the analysis pipeline
// =============================================

export async function runSiteAnalysis(
  recordId: string,
  /**
   * Only so the failure line below can name the session an operator would
   * search by. Optional because the admin route analyses a record that is not
   * yet attached to any session, and a line that says `"session_id":null` is
   * honest where a line that repeats the record id there would not be.
   */
  opts?: { sessionId?: string | null },
): Promise<void> {
  const supabase = createServiceRoleClient();

  // Mark as running. Retried once and logged by writeScanRecord; a failure here
  // is not fatal because the final write below sets the real status.
  await writeScanRecord(recordId, { status: 'running', started_at: new Date().toISOString() }, 'running');

  // Get the record.
  //
  // BOUNDED AND REPORTED, and it is a READ, so it is NOT one of the three
  // discarded-result WRITES annotated in this file — those are deliberately
  // unchanged. This read is the FIRST unbounded await inside the analyze
  // route's after() callback, so under a PostgREST that accepts and never
  // answers it froze the whole background task here: no analysis, no status
  // change, no line, and the 200 already shipped. The outer deadline in the
  // route would eventually end it, but only after SITE_ANALYSIS_DEADLINE_MS,
  // and it could not say WHICH await had stalled. Five seconds is the same
  // after()-path budget every other Supabase read on a background path uses.
  const {
    data: record,
    error: recordErr,
    status: recordStatus,
  } = await supabase
    .from('onboarding_site_intelligence')
    .select('*')
    .eq('id', recordId)
    .abortSignal(AbortSignal.timeout(SUPABASE_READ_TIMEOUT_MS_AFTER))
    .single();

  if (recordErr) {
    logSupabaseFailure(
      SUPABASE_READ_FAILURE_TAG,
      {
        route: `runSiteAnalysis(record ${recordId})`,
        table: 'onboarding_site_intelligence',
        eventType: 'analysis_record_lookup',
        sessionId: opts?.sessionId ?? '',
        clientId: null,
        succeeded:
          'the analysis never started and the record is marked failed so nothing waits on it',
      },
      normaliseAuditFault(
        recordStatus,
        recordErr,
        'the site-intelligence record read was refused with no error body',
      ),
    );
  }

  if (!record) {
    if (recordErr) await markScanRecordFailed(recordId);
    throw new Error('Site intelligence record not found');
  }

  let websiteUrl = record.website_url;

  try {
    const normalised = normaliseScanUrl(websiteUrl);
    if (!normalised.ok) {
      throw new ScanError('invalid_address', `stored address rejected (${normalised.reason}): ${String(websiteUrl).slice(0, 120)}`);
    }
    websiteUrl = normalised.url;
    // Before any provider spends a credit: a domain that does not resolve cannot be scanned.
    if (!(await hostResolves(normalised.host))) {
      throw new ScanError('site_unreachable', `DNS lookup found no such host: ${normalised.host}`, normalised.host);
    }

    // Build provider list
    const providers: SiteIntelligenceProvider[] = [];
    const providersUsed = { firecrawl: false, wappalyzer: false, builtwith: false, pagespeed: false };

    if (hasFirecrawlKey()) {
      const { FirecrawlProvider } = await import('./providers/firecrawl');
      providers.push(new FirecrawlProvider());
      providersUsed.firecrawl = true;
    }

    if (hasWappalyzerKey()) {
      const { WappalyzerProvider } = await import('./providers/wappalyzer');
      providers.push(new WappalyzerProvider());
      providersUsed.wappalyzer = true;
    }

    if (hasBuiltWithKey()) {
      const { BuiltWithProvider } = await import('./providers/builtwith');
      providers.push(new BuiltWithProvider());
      providersUsed.builtwith = true;
    }

    if (hasPageSpeedKey()) {
      const { PageSpeedProvider } = await import('./providers/pagespeed');
      providers.push(new PageSpeedProvider());
      providersUsed.pagespeed = true;
    }

    if (providers.length === 0) {
      throw new Error('No intelligence providers available. Set FIRECRAWL_API_KEY at minimum.');
    }

    // Run all providers concurrently
    const results = await Promise.allSettled(
      providers.map(p => p.run(websiteUrl))
    );

    const successfulResults: ProviderResult[] = [];
    const errors: string[] = [];
    // The scanner (Firecrawl) is the only provider that reads the page, so its
    // classified failure is the cause to report when the scan comes back empty.
    let scannerFailure: ScanError | undefined;
    let pagespeedFailed = !providersUsed.pagespeed;
    let pagespeedReason: PageSpeedFailureReason = providersUsed.pagespeed ? 'unknown' : 'not_configured';

    results.forEach((result, i) => {
      if (result.status === 'fulfilled') {
        successfulResults.push(result.value);
      } else {
        errors.push(`${providers[i].name}: ${result.reason}`);
        console.error(`Provider ${providers[i].name} failed:`, result.reason);
        if (providers[i].name === 'pagespeed') {
          pagespeedFailed = true;
          pagespeedReason = pageSpeedFailureReason(result.reason);
        }
        if (providers[i].name === 'firecrawl') scannerFailure = toScanError(result.reason, normalised.host);
      }
    });

    if (successfulResults.length === 0) {
      throw scannerFailure ?? new ScanError('scanner_unavailable', `All providers failed: ${errors.join('; ')}`, normalised.host);
    }

    // Merge results
    const merged = mergeProviderResults(successfulResults);
    if (pagespeedFailed) merged.metrics = { ...merged.metrics, pagespeed_unavailable: true, pagespeed_unavailable_reason: pagespeedReason };

    // Bug #1 fix: a "completed" analysis must contain ACTUAL business
    // signals. The old test (successfulResults.length > 0) treated any
    // fulfilled provider result as success — but Firecrawl returns
    // fulfilled-with-empty-content for non-resolving domains, robots.txt-
    // blocked URLs, and domain-parking pages. Those previously wrote
    // status='completed' with garbage data, and the public analyze
    // route's link-only-on-completed guard would then trust the status
    // and overwrite a session's prior good prefill with the garbage.
    //
    // The first attempt at this fix used { brand_name OR primary_services
    // OR primary_locations }. Verification against
    // https://invalid-domain-xyz.invalid surfaced a hole: Firecrawl
    // SYNTHESIZES brand_name from the URL slug ("Invalid Domain Xyz")
    // and produces a template business_summary ("X is a local
    // business...") even when no real content was extracted. Both of
    // those fields are bypassable by URL crafting and must NOT be
    // trusted as gating signals.
    //
    // Tightened predicate — gate on signals that REQUIRE real-page
    // content to populate. Any ONE of these is enough; the breadth
    // is the safety margin against false-rejection of legitimately
    // sparse sites:
    //   - primary_services entries (Firecrawl needs to parse pages)
    //   - primary_locations entries (needs schema or address text)
    //   - a non-empty contact_public.phone (page text or schema)
    //   - a non-empty contact_public.address (page text or schema)
    //   - key_pages entries (Firecrawl found at least one real page)
    //
    // Explicit trim() on phone/address: an empty/whitespace contact
    // object must not pass; matches the pattern used for brand_name
    // checks elsewhere.
    //
    // Note: this changes admin /new flow behavior too — a previously
    // "completed but empty" admin analysis now shows as 'failed' with
    // the plain-language error below. SiteIntelligencePanel already
    // has a failed-state render (red banner + Retry button at
    // lines 175-198) so no admin UI change is needed.
    const hasUsableContent =
      (merged.insights.primary_services?.length ?? 0) > 0 ||
      (merged.insights.primary_locations?.length ?? 0) > 0 ||
      (typeof merged.insights.contact_public?.phone === 'string' &&
        merged.insights.contact_public.phone.trim().length > 0) ||
      (typeof merged.insights.contact_public?.address === 'string' &&
        merged.insights.contact_public.address.trim().length > 0) ||
      (merged.insights.key_pages?.length ?? 0) > 0;

    if (!hasUsableContent) {
      // Preserve provider-level error detail in console logs for
      // operator debugging (Vercel logs). The record's `error` column
      // gets the plain-language line so admin + client UIs render a
      // useful message uniformly.
      if (errors.length > 0) {
        console.error(
          '[runSiteAnalysis] Discarding empty-content analysis for record',
          recordId,
          '— providers failed:',
          errors.join('; ')
        );
      } else {
        console.error(
          '[runSiteAnalysis] Discarding empty-content analysis for record',
          recordId,
          '— providers fulfilled but extracted no brand_name, primary_services, or primary_locations.'
        );
      }
      throw (
        scannerFailure ??
        new ScanError('no_content', 'providers fulfilled but extracted no services, locations, phone, address or key pages', normalised.host)
      );
    }

    // Build prefill map and question overrides
    const prefillMap = buildPrefillMap(merged.insights, merged.techStack, merged.branding);
    const questionOverrides = buildQuestionOverrides(merged.insights, merged.techStack.cms, merged.techStack);

    // Save results. If the completed write cannot land (after one retry), mark
    // the record failed with a stored reason so it never sits at 'running'.
    const saved = await writeScanRecord(
      recordId,
      {
        status: 'completed',
        completed_at: new Date().toISOString(),
        providers_used: providersUsed,
        branding: merged.branding,
        insights: merged.insights,
        tech_stack: merged.techStack,
        metrics: merged.metrics,
        prefill_map: prefillMap,
        question_overrides: questionOverrides,
        evidence: merged.evidence,
        error: errors.length > 0 ? `Partial failure: ${errors.join('; ')}` : null,
      },
      'completed',
    );
    if (!saved) {
      await writeScanRecord(
        recordId,
        { status: 'failed', completed_at: new Date().toISOString(), error: SCAN_SAVE_FAILED_MESSAGE },
        'failed (results could not be saved)',
      );
    }

  } catch (err) {
    // The record's `error` is read back by the client's status poll, so it
    // holds only the class's client-safe message. The precise cause goes to
    // the log and to the record's evidence, which the client never sees.
    const failure = failureRecordFields(err, String(websiteUrl), extractDomain(String(websiteUrl)));
    const errorMessage = failure.error;
    console.error(
      `Site analysis failed (${failure.cls}) for record ${recordId}: ${failure.staffDetail}`,
      err instanceof ScanError ? '' : err,
    );

    await writeScanRecord(
      recordId,
      {
        status: 'failed',
        completed_at: new Date().toISOString(),
        error: errorMessage,
        evidence: failure.evidence,
      },
      'failed',
    );
  }
}

// =============================================
// Get site intelligence record
// =============================================

export async function getSiteIntelligence(
  recordId: string,
  opts?: { signal?: AbortSignal; failOnError?: boolean },
): Promise<SiteIntelligenceRecord | null> {
  const supabase = createServiceRoleClient();

  // `.abortSignal` precedes `.single()`, which returns a PostgrestBuilder and
  // does not carry it.
  let query = supabase
    .from('onboarding_site_intelligence')
    .select('*')
    .eq('id', recordId);
  if (opts?.signal) query = query.abortSignal(opts.signal);
  const { data, error } = await query.single();

  if (error && opts?.failOnError && !isNoRowError(error)) {
    throw new DatabaseError(`site intelligence read failed: ${error.code || 'no code'} ${error.message}`);
  }
  if (error || !data) return null;
  return data as SiteIntelligenceRecord;
}

// =============================================
// Link site intelligence to session and snapshot
// =============================================

export class SiteIntelligenceNotLinkableError extends Error {
  readonly reason: 'not_found' | 'not_completed';

  constructor(reason: 'not_found' | 'not_completed') {
    super('Site intelligence record not found or not completed');
    this.name = 'SiteIntelligenceNotLinkableError';
    this.reason = reason;
  }
}

/**
 * linkSiteIntelligenceToSession for the background path: one retry on a
 * database failure, then the caller logs the error with the session id.
 */
export async function linkSiteIntelligenceToSessionWithRetry(
  sessionId: string,
  siId: string,
  opts?: { signal?: AbortSignal },
): Promise<void> {
  try {
    await linkSiteIntelligenceToSession(sessionId, siId, opts);
  } catch (err) {
    if (!isDatabaseFailure(err)) throw err;
    await linkSiteIntelligenceToSession(sessionId, siId, opts);
  }
}

export async function linkSiteIntelligenceToSession(
  sessionId: string,
  siId: string,
  opts?: { signal?: AbortSignal },
): Promise<void> {
  const supabase = createServiceRoleClient();

  // Get the intelligence record
  const si = await getSiteIntelligence(siId, { ...opts, failOnError: true });
  if (!si) throw new SiteIntelligenceNotLinkableError('not_found');
  if (si.status !== 'completed') throw new SiteIntelligenceNotLinkableError('not_completed');

  // Update session with reference and snapshots. BOTH halves take the signal:
  // this helper is TWO round trips, so bounding only the read would leave the
  // write able to hang the caller on its own.
  let update = supabase
    .from('onboarding_sessions')
    .update({
      site_intelligence_id: siId,
      si_prefill_snapshot: si.prefill_map,
      si_overrides_snapshot: si.question_overrides,
      si_branding_snapshot: si.branding,
      si_insights_snapshot: si.insights,
    })
    .eq('id', sessionId);
  if (opts?.signal) update = update.abortSignal(opts.signal);
  const { error } = await update;

  if (error) {
    throw new DatabaseError(`Failed to link site intelligence: ${error.message}`);
  }
}
