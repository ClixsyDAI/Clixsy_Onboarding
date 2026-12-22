/**
 * The site's own markup and CSS, as the site serves it: the homepage HTML fetched
 * directly plus the stylesheets it links from its own domain. Firecrawl's HTML is the
 * rendered page, so it also carries styles that third-party widgets (chat tabs, consent
 * managers, review badges) inject at run time; those are not the site's fonts.
 */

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

/** Fetches a first-party URL, following at most 3 redirects itself and re-checking the host and the site on every hop. */
async function getText(url: string, site: string, deadline: number, maxBytes: number): Promise<{ url: string; text: string; type: string } | undefined> {
  try {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const u = new URL(current);
      if (!/^https?:$/.test(u.protocol) || isPrivateHost(u.hostname) || !isFirstPartyHost(u.hostname, site)) return undefined;
      const res = await fetch(current, { headers: { 'user-agent': USER_AGENT, accept: 'text/html,text/css,*/*' }, signal: AbortSignal.timeout(Math.max(500, deadline - Date.now())), redirect: 'manual' });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location) return undefined;
        current = new URL(location, current).href;
        continue;
      }
      if (!res.ok) return undefined;
      return { url: current, text: (await res.text()).slice(0, maxBytes), type: res.headers.get('content-type') ?? '' };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** The homepage as served plus its own-domain stylesheets, or undefined when the served page can't be read. */
export async function fetchFirstPartyStyle(pageUrl: string, budgetMs = STYLE_BUDGET_MS): Promise<string | undefined> {
  let site: URL;
  try { site = new URL(pageUrl); } catch { return undefined; }
  if (!/^https?:$/.test(site.protocol) || isPrivateHost(site.hostname)) return undefined;
  const base = siteName(site.hostname);
  const deadline = Date.now() + budgetMs;

  const page = await getText(pageUrl, base, deadline, MAX_HTML_BYTES);
  if (!page || !/html/i.test(page.type) || !/<head|<html/i.test(page.text)) return undefined;
  if (/<title>[^<]*(?:attention required|just a moment|access denied)/i.test(page.text)) return undefined;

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
