// A scan's page list comes from the site's URL map, which also holds assets
// (/styles.css, /sitemap.xml, /s.js) and platform endpoints (/cdn-cgi/trace).
// Only real, readable pages may be listed to the client or fetched as priority
// pages. Pure and client-safe: the wizard applies it again when it renders,
// so records stored before this filter existed are cleaned as well.

const ASSET_EXTENSIONS = new Set([
  'css', 'js', 'mjs', 'cjs', 'map', 'xml', 'json', 'jsonld', 'txt', 'csv', 'rss', 'atom', 'ics', 'webmanifest',
  'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'avif', 'ico', 'bmp', 'tif', 'tiff',
  'woff', 'woff2', 'ttf', 'otf', 'eot',
  'md', 'markdown', 'rst', 'yml', 'yaml', 'log', 'sql',
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'zip', 'gz', 'mp3', 'mp4', 'mov', 'webm', 'wav',
]);

const ENDPOINT_SEGMENTS = new Set([
  'cdn-cgi', 'wp-json', 'wp-admin', 'wp-content', 'wp-includes', 'wp-login', 'xmlrpc',
  '_next', '_nuxt', '_astro', '_vercel', '.well-known', 'static', 'assets', 'api',
  'feed', 'trace', 'sitemap', 'robots', 'cart', 'checkout', 'my-account',
]);

export function isRealPageUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const path = parsed.pathname.toLowerCase();
  const last = path.split('/').filter(Boolean).pop() ?? '';
  const dot = last.lastIndexOf('.');
  if (dot > 0 && ASSET_EXTENSIONS.has(last.slice(dot + 1))) return false;
  return !ENDPOINT_SEGMENTS.has(path.split('/').filter(Boolean)[0] ?? '');
}

function titleCase(s: string): string {
  return s.replace(/\b\w/g, (c) => c.toUpperCase());
}

export function titleFromPath(url: string): string {
  try {
    const raw = new URL(url).pathname.split('/').filter(Boolean).pop() ?? '';
    let seg = raw;
    try { seg = decodeURIComponent(raw); } catch { /* keep as typed */ }
    const name = seg.replace(/\.(html?|php|aspx?)$/i, '').replace(/[-_+]+/g, ' ').trim();
    return name ? titleCase(name) : 'Home';
  } catch {
    return 'Page';
  }
}

/** A page's own <title> trimmed to its leading segment ("About Us | Firm" becomes "About Us"). */
export function cleanPageTitle(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const first = raw.split(/\s[|\u2013\u2014]\s|\s-\s/)[0]?.replace(/\s+/g, ' ').trim() ?? '';
  if (first.length < 2) return undefined;
  return first.length > 70 ? `${first.slice(0, 67).trimEnd()}...` : first;
}

const HOSTNAME_ONLY = /^(https?:\/\/)?([a-z0-9-]+\.)+[a-z]{2,}\/?$/i;

/** Titles that appear on several pages, or on the homepage, are the site's generic title, not the page's own. */
export function genericTitles(homepageTitle: unknown, mapTitles: Iterable<unknown>): Set<string> {
  const generic = new Set<string>();
  const home = cleanPageTitle(homepageTitle);
  if (home) generic.add(home.toLowerCase());
  const counts = new Map<string, number>();
  for (const t of mapTitles) {
    const c = cleanPageTitle(t)?.toLowerCase();
    if (c) counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  for (const [t, n] of counts) if (n > 1) generic.add(t);
  return generic;
}

export function keyPageTitle(url: string, ownTitle?: unknown, generic?: Set<string>): string {
  const own = cleanPageTitle(ownTitle);
  const atRoot = (() => { try { return new URL(url).pathname.replace(/\/+$/, '') === ''; } catch { return false; } })();
  if (own && !HOSTNAME_ONLY.test(own) && (atRoot || !generic?.has(own.toLowerCase()))) return own;
  return titleFromPath(url);
}

export function realKeyPages<T extends { url: string }>(pages: T[] | undefined | null): T[] {
  if (!Array.isArray(pages)) return [];
  const seen = new Set<string>();
  return pages.filter((p) => {
    if (!p || typeof p.url !== 'string' || !isRealPageUrl(p.url)) return false;
    const key = p.url.replace(/\/+$/, '').toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
