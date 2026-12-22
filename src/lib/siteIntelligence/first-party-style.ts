/**
 * The site's own markup and CSS, as the site serves it: the homepage HTML fetched
 * directly plus the stylesheets it links from its own domain. Firecrawl's HTML is the
 * rendered page, so it also carries styles that third-party widgets (chat tabs, consent
 * managers, review badges) inject at run time; those are not the site's fonts.
 */

import { promises as dns } from 'node:dns';
import { isIP } from 'node:net';

const STYLE_BUDGET_MS = 6_000;
const MAX_HTML_BYTES = 2_000_000;
const MAX_CSS_BYTES = 1_500_000;
const MAX_STYLESHEETS = 6;
const USER_AGENT = 'Mozilla/5.0 (compatible; ClixsyOnboardingScan/1.0)';

const siteName = (host: string) => host.toLowerCase().replace(/^www\./, '');

function isFirstPartyHost(host: string, site: string): boolean {
  const h = siteName(host);
  return h === site || h.endsWith(`.${site}`);
}

function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || h.includes(':') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(h) || !h.includes('.');
}

const MAX_REDIRECTS = 3;

function ipv4Parts(addr: string): number[] | undefined {
  const parts = addr.split('.').map(Number);
  return parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? parts : undefined;
}

function isNonPublicV4(addr: string): boolean {
  const p = ipv4Parts(addr);
  if (!p) return true;
  const [a, b, c] = p;
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0 && c === 0)
    || (a === 198 && (b === 18 || b === 19));
}

function expandV6(addr: string): number[] | undefined {
  let a = addr.toLowerCase().split('%')[0];
  const tail = a.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    const v4 = ipv4Parts(tail[1]);
    if (!v4) return undefined;
    a = a.slice(0, -tail[1].length) + ((v4[0] << 8) | v4[1]).toString(16) + ':' + ((v4[2] << 8) | v4[3]).toString(16);
  }
  const halves = a.split('::');
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return undefined;
  const groups = [...head, ...Array(fill).fill('0'), ...rest].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : undefined;
}

/** True for any address a public website must never resolve to: private, loopback, link-local, unique-local, multicast, unspecified, in IPv4 or IPv6 (including IPv4-mapped and NAT64 forms). */
export function isNonPublicAddress(addr: string): boolean {
  const family = isIP(addr);
  if (family === 4) return isNonPublicV4(addr);
  if (family !== 6) return true;
  const g = expandV6(addr);
  if (!g) return true;
  const embedded = `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return isNonPublicV4(embedded);
  if (g[0] === 0x64 && g[1] === 0xff9b) return isNonPublicV4(embedded);
  if (g[0] === 0x2002) return isNonPublicV4(`${g[1] >> 8}.${g[1] & 255}.${g[2] >> 8}.${g[2] & 255}`);
  return (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xff00) === 0xff00;
}

export type HostResolver = (host: string) => Promise<string[]>;
const systemResolver: HostResolver = async (host) => (await dns.lookup(host, { all: true })).map((r) => r.address);
let resolveHost: HostResolver = systemResolver;
/** Test seam: replaces the DNS lookup; call with no argument to restore it. */
export function setHostResolver(resolver?: HostResolver): void {
  resolveHost = resolver ?? systemResolver;
}

/** A host is fetched only when every address it resolves to is public. */
async function resolvesPublicly(host: string, deadline: number): Promise<boolean> {
  if (isIP(host.replace(/^\[|\]$/g, ''))) return !isNonPublicAddress(host.replace(/^\[|\]$/g, ''));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const addrs = await Promise.race([
      resolveHost(host),
      new Promise<never>((_r, reject) => { timer = setTimeout(() => reject(new Error('dns timeout')), Math.max(500, deadline - Date.now())); }),
    ]);
    return addrs.length > 0 && addrs.every((a) => !isNonPublicAddress(a));
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Reads at most maxBytes of the body and stops pulling from the connection after that. */
export async function readCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return (await res.text()).slice(0, maxBytes);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const bytes = new Uint8Array(Math.min(total, maxBytes));
  let at = 0;
  for (const c of chunks) {
    const part = c.subarray(0, Math.max(0, bytes.length - at));
    bytes.set(part, at);
    at += part.length;
  }
  return new TextDecoder().decode(bytes);
}

/** What happened to the direct fetch of the homepage, for the scan log. */
export interface FirstPartyReport {
  status?: number;
  bytes?: number;
  contentType?: string;
  reason?: string;
  ms?: number;
}

/** Fetches a first-party URL, following at most 3 redirects itself and re-checking the host, what it resolves to, and the site on every hop. */
async function getText(url: string, site: string, deadline: number, maxBytes: number, report?: FirstPartyReport): Promise<{ url: string; text: string; type: string } | undefined> {
  const refuse = (reason: string) => { if (report) report.reason = reason; return undefined; };
  try {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const u = new URL(current);
      if (!/^https?:$/.test(u.protocol) || isPrivateHost(u.hostname) || !isFirstPartyHost(u.hostname, site)) return refuse(`host-refused:${u.hostname}`);
      if (!(await resolvesPublicly(u.hostname, deadline))) return refuse(`dns-refused:${u.hostname}`);
      const res = await fetch(current, { headers: { 'user-agent': USER_AGENT, accept: 'text/html,text/css,*/*' }, signal: AbortSignal.timeout(Math.max(500, deadline - Date.now())), redirect: 'manual' });
      if (report) report.status = res.status;
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location) return refuse(`redirect-without-location:${res.status}`);
        current = new URL(location, current).href;
        continue;
      }
      if (!res.ok) return refuse(`http-${res.status}`);
      const text = await readCapped(res, maxBytes);
      const type = res.headers.get('content-type') ?? '';
      if (report) { report.bytes = text.length; report.contentType = type; }
      return { url: current, text, type };
    }
    return refuse('too-many-redirects');
  } catch (err) {
    return refuse(`fetch-error:${(err as { name?: string } | null)?.name ?? 'unknown'}`);
  }
}

/** The homepage as served plus its own-domain stylesheets, or undefined when the served page can't be read. */
export async function fetchFirstPartyStyle(pageUrl: string, budgetMs = STYLE_BUDGET_MS, report?: FirstPartyReport): Promise<string | undefined> {
  const started = Date.now();
  const text = await readFirstPartyStyle(pageUrl, budgetMs, report);
  if (report) { report.ms = Date.now() - started; if (!text && !report.reason) report.reason = 'unusable'; }
  return text;
}

async function readFirstPartyStyle(pageUrl: string, budgetMs: number, report?: FirstPartyReport): Promise<string | undefined> {
  let site: URL;
  try { site = new URL(pageUrl); } catch { if (report) report.reason = 'bad-url'; return undefined; }
  if (!/^https?:$/.test(site.protocol) || isPrivateHost(site.hostname)) { if (report) report.reason = 'host-refused'; return undefined; }
  const base = siteName(site.hostname);
  const deadline = Date.now() + budgetMs;

  const page = await getText(pageUrl, base, deadline, MAX_HTML_BYTES, report);
  if (!page) return undefined;
  if (!/html/i.test(page.type) || !/<head|<html/i.test(page.text)) { if (report) report.reason = 'not-html'; return undefined; }
  if (/<title>[^<]*(?:attention required|just a moment|access denied)/i.test(page.text)) { if (report) report.reason = 'challenge-page'; return undefined; }

  const hrefs: string[] = [];
  for (const m of page.text.matchAll(/<link\b[^>]*>/gi)) {
    if (!/\brel\s*=\s*["']?[^"'>]*stylesheet/i.test(m[0])) continue;
    const href = m[0].match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1];
    if (!href) continue;
    try {
      const u = new URL(href, page.url);
      if (/^https?:$/.test(u.protocol) && isFirstPartyHost(u.hostname, base) && !isPrivateHost(u.hostname) && !hrefs.includes(u.href)) hrefs.push(u.href);
    } catch { /* skip */ }
  }
  const sheets = await Promise.all(hrefs.slice(0, MAX_STYLESHEETS).map((h) => getText(h, base, deadline, MAX_CSS_BYTES)));
  const css = sheets.filter((s): s is NonNullable<typeof s> => !!s && /css|text\/plain/i.test(s.type)).map((s) => `<style>${s.text}</style>`);
  return [page.text, ...css].join('\n');
}
