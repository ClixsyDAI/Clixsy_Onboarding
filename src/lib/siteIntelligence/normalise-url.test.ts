// Run: npx tsx src/lib/siteIntelligence/normalise-url.test.ts
//
// Every address shape D14.01 named, through the one normaliser the public
// analyze route and runSiteAnalysis share. The "does not resolve" case is
// two checks: the shape passes (it is a well-formed address), and the
// resolver check reports it as not found without spending a Firecrawl credit.

import { normaliseScanUrl } from './normalise-url';
import { hostResolves } from './reachability';

function assert(cond: boolean, label: string) {
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${label}`);
  if (!cond) process.exitCode = 1;
}

function accepts(input: string, expectedUrl: string, expectedHost: string) {
  const r = normaliseScanUrl(input);
  assert(
    r.ok && r.url === expectedUrl && r.host === expectedHost,
    `${JSON.stringify(input)} -> ${r.ok ? r.url : 'rejected: ' + r.reason} (want ${expectedUrl})`,
  );
}

function rejects(input: string, reason: string) {
  const r = normaliseScanUrl(input);
  assert(!r.ok && r.reason === reason, `${JSON.stringify(input)} rejected as ${reason} (got ${r.ok ? r.url : r.reason})`);
}

async function main() {
  console.log('--- accepted shapes ---');
  accepts('example.com', 'https://example.com', 'example.com');
  accepts('www.example.com', 'https://www.example.com', 'www.example.com');
  accepts('http://example.com', 'http://example.com', 'example.com');
  accepts('HTTPS://WWW.EXAMPLE.COM/', 'https://www.example.com', 'www.example.com');
  accepts('https://example.com/some/path', 'https://example.com/some/path', 'example.com');
  accepts('  example.com  ', 'https://example.com', 'example.com');
  accepts('www.cellinolaw.com/', 'https://www.cellinolaw.com', 'www.cellinolaw.com');
  accepts('https://Example.COM/Some/Path?Q=1', 'https://example.com/Some/Path?Q=1', 'example.com');
  accepts('example.com.', 'https://example.com', 'example.com');
  accepts('https://example.com./about', 'https://example.com/about', 'example.com');
  accepts('nonexistent-d1401-test.invalid', 'https://nonexistent-d1401-test.invalid', 'nonexistent-d1401-test.invalid');

  console.log('--- rejected shapes ---');
  rejects('not a url', 'whitespace');
  rejects('', 'empty');
  rejects('   ', 'empty');
  rejects('example .com', 'whitespace');
  rejects('localhost', 'host');
  rejects('N/A', 'host');
  rejects('ftp://example.com', 'scheme');
  rejects('javascript:alert(1)', 'host');

  console.log('--- a domain that does not resolve ---');
  const notFound = async () => {
    throw Object.assign(new Error('getaddrinfo ENOTFOUND nonexistent-d1401-test.invalid'), { code: 'ENOTFOUND' });
  };
  assert((await hostResolves('nonexistent-d1401-test.invalid', notFound)) === false, 'ENOTFOUND -> does not resolve');
  for (const code of ['EAI_NONAME', 'EAI_NODATA', 'NXDOMAIN']) {
    const gone = async () => {
      throw Object.assign(new Error(code), { code });
    };
    assert((await hostResolves('nonexistent-d1401-test.invalid', gone)) === false, `${code} -> does not resolve`);
  }
  const resolverBroken = async () => {
    throw Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' });
  };
  assert((await hostResolves('example.com', resolverBroken)) === true, 'a resolver fault on our side does not block the scan');
  const never = () => new Promise<never>(() => {});
  assert((await hostResolves('example.com', never, 50)) === true, 'a stalled lookup does not block the scan');
  assert((await hostResolves('example.com', async () => ({ address: '93.184.216.34' }))) === true, 'a resolving host passes');
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
