import { promises as dns } from 'node:dns';

export const DNS_CHECK_TIMEOUT_MS = 8_000;

const NO_SUCH_HOST: ReadonlySet<string> = new Set(['ENOTFOUND', 'ENODATA', 'EAI_NONAME', 'EAI_NODATA', 'NXDOMAIN']);

type Lookup = (host: string) => Promise<unknown>;

/**
 * Does the host resolve? Run before any Firecrawl call so a typo'd domain
 * costs no credits. Only a definite "no such host" answer returns false: a
 * slow or failing resolver on our side says nothing about the client's site,
 * so those return true and let the scan decide.
 */
export async function hostResolves(
  host: string,
  lookup: Lookup = (h) => dns.lookup(h),
  timeoutMs = DNS_CHECK_TIMEOUT_MS,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  try {
    const result = await Promise.race([lookup(host).then(() => 'ok' as const), timeout]);
    return result === 'ok' || result === 'timeout';
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    return !(code && NO_SUCH_HOST.has(code));
  } finally {
    if (timer) clearTimeout(timer);
  }
}
