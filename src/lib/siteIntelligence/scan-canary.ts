import type { SiteIntelligenceRecord } from './schemas';

export const CANARY_URL = 'https://www.cellinolaw.com/';
export const CANARY_DEADLINE_MS = 100_000;

export type CanaryFailure =
  | 'create_failed'
  | 'scan_failed'
  | 'timeout'
  | 'no_record'
  | 'wrong_content';

export interface CanaryVerdict {
  ok: boolean;
  durationMs: number;
  businessName: string | null;
  phone: string | null;
  locations: number;
  services: number;
  pageSpeed: 'ok' | 'unavailable' | 'not_configured';
  failure?: CanaryFailure;
  cause?: string;
}

export interface CanaryDeps {
  create(url: string): Promise<string>;
  run(recordId: string): Promise<void>;
  get(recordId: string): Promise<SiteIntelligenceRecord | null>;
  remove(recordId: string): Promise<void>;
  now?: () => number;
  deadlineMs?: number;
}

function pageSpeedState(rec: SiteIntelligenceRecord): CanaryVerdict['pageSpeed'] {
  if (!rec.providers_used?.pagespeed) return 'not_configured';
  return typeof rec.metrics?.performance_score === 'number' ? 'ok' : 'unavailable';
}

export function judgeRecord(rec: SiteIntelligenceRecord): Omit<CanaryVerdict, 'durationMs'> {
  const businessName = rec.insights?.brand_name?.trim() || null;
  const phone = rec.insights?.contact_public?.phone?.trim() || null;
  const locations =
    (rec.insights?.primary_locations?.length ?? 0) + (rec.insights?.secondary_locations?.length ?? 0);
  const services =
    (rec.insights?.primary_services?.length ?? 0) + (rec.insights?.secondary_services?.length ?? 0);
  const base = { businessName, phone, locations, services, pageSpeed: pageSpeedState(rec) };

  if (rec.status !== 'completed') {
    const detail = rec.evidence?.[0]?.excerpt || rec.error || `record status ${rec.status}`;
    return { ok: false, ...base, failure: 'scan_failed', cause: detail };
  }
  const missing: string[] = [];
  if (!businessName || !/cellino/i.test(businessName)) {
    missing.push(`business name "${businessName ?? ''}" does not contain "Cellino"`);
  }
  if (!phone) missing.push('no phone number found');
  if (locations < 1) missing.push('no locations found');
  if (missing.length > 0) {
    return { ok: false, ...base, failure: 'wrong_content', cause: missing.join('; ') };
  }
  return { ok: true, ...base };
}

export async function runScanCanary(deps: CanaryDeps): Promise<CanaryVerdict> {
  const now = deps.now ?? Date.now;
  const started = now();
  const fail = (failure: CanaryFailure, cause: string): CanaryVerdict => ({
    ok: false,
    durationMs: now() - started,
    businessName: null,
    phone: null,
    locations: 0,
    services: 0,
    pageSpeed: 'not_configured',
    failure,
    cause,
  });

  let recordId: string;
  try {
    recordId = await deps.create(CANARY_URL);
  } catch (err) {
    return fail('create_failed', err instanceof Error ? err.message : String(err));
  }

  try {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), deps.deadlineMs ?? CANARY_DEADLINE_MS);
    });
    let outcome: 'done' | 'timeout' | { error: unknown };
    try {
      outcome = await Promise.race([
        deps.run(recordId).then(() => 'done' as const, (error: unknown) => ({ error })),
        deadline,
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (outcome === 'timeout') {
      return fail('timeout', `the scan did not finish within ${(deps.deadlineMs ?? CANARY_DEADLINE_MS) / 1000} seconds`);
    }
    if (typeof outcome === 'object') {
      return fail('scan_failed', outcome.error instanceof Error ? outcome.error.message : String(outcome.error));
    }
    const rec = await deps.get(recordId);
    if (!rec) return fail('no_record', 'the scan record could not be read back');
    return { ...judgeRecord(rec), durationMs: now() - started };
  } finally {
    await deps.remove(recordId).catch((err) => {
      console.error('[scan-canary] could not delete the canary record', recordId, err);
    });
  }
}
