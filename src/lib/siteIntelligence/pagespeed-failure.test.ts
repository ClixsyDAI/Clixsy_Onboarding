// Run: npx tsx src/lib/siteIntelligence/pagespeed-failure.test.ts (also collected by `npm test`)
//
// The PageSpeed "unavailable" message must name the real cause: timeout, rate
// limit (429), other API error, missing key, or network failure.

import assert from 'node:assert/strict';
import { PageSpeedProvider, PageSpeedError, pageSpeedFailureReason } from './providers/pagespeed';
import { pageSpeedUnavailableMessage, PAGESPEED_FAILURE_REASONS, type PageSpeedFailureReason } from './pagespeed-message';
import { metricsSchema } from './schemas';

const realFetch = globalThis.fetch;

async function reasonOf(run: () => Promise<unknown>): Promise<PageSpeedFailureReason> {
  try {
    await run();
  } catch (err) {
    assert.ok(err instanceof PageSpeedError, `a PageSpeedError, got ${String(err)}`);
    return err.reason;
  }
  throw new Error('expected the provider to throw');
}

async function main() {
  const provider = () => new PageSpeedProvider().run('https://www.example.com');

  delete process.env.PAGESPEED_API_KEY;
  assert.equal(await reasonOf(provider), 'not_configured', 'missing key');

  process.env.PAGESPEED_API_KEY = 'ps-test-key';

  globalThis.fetch = (async () => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  }) as typeof fetch;
  assert.equal(await reasonOf(provider), 'timeout', 'TimeoutError from the abort signal');

  globalThis.fetch = (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch;
  assert.equal(await reasonOf(provider), 'network', 'a dropped connection');

  globalThis.fetch = (async () => new Response('{}', { status: 429 })) as typeof fetch;
  assert.equal(await reasonOf(provider), 'rate_limit', 'HTTP 429 (retried once, still 429)');

  globalThis.fetch = (async () => new Response('{}', { status: 400 })) as typeof fetch;
  assert.equal(await reasonOf(provider), 'api_error', 'HTTP 400');

  globalThis.fetch = (async () => new Response('{}', { status: 500 })) as typeof fetch;
  assert.equal(await reasonOf(provider), 'api_error', 'HTTP 500 (retried once, still 500)');
  globalThis.fetch = realFetch;
  delete process.env.PAGESPEED_API_KEY;

  assert.equal(pageSpeedFailureReason(new DOMException('x', 'TimeoutError')), 'timeout');
  assert.equal(pageSpeedFailureReason(new DOMException('x', 'AbortError')), 'timeout');
  assert.equal(pageSpeedFailureReason(new Error('something else')), 'unknown');

  // Each cause has its own plain-language message, and only a timeout says so.
  const messages = PAGESPEED_FAILURE_REASONS.map((r) => pageSpeedUnavailableMessage(r));
  assert.equal(new Set(messages).size, messages.length, 'every reason has a different message');
  assert.match(pageSpeedUnavailableMessage('timeout'), /took too long/);
  assert.match(pageSpeedUnavailableMessage('rate_limit'), /too many requests/);
  assert.match(pageSpeedUnavailableMessage('api_error'), /returned an error/);
  assert.match(pageSpeedUnavailableMessage('not_configured'), /key is missing/);
  assert.match(pageSpeedUnavailableMessage('network'), /could not reach/);
  for (const r of ['rate_limit', 'api_error', 'not_configured', 'network'] as const) {
    assert.doesNotMatch(pageSpeedUnavailableMessage(r), /in time|took too long/, `${r} is not described as a timeout`);
  }
  assert.doesNotMatch(pageSpeedUnavailableMessage(undefined), /in time|took too long/, 'a record without a stored cause is not called a timeout');
  for (const m of messages) assert.doesNotMatch(m, /\b(429|HTTP|API|Error)\b/, `plain wording: ${m}`);

  assert.equal(metricsSchema.parse({ pagespeed_unavailable: true, pagespeed_unavailable_reason: 'rate_limit' }).pagespeed_unavailable_reason, 'rate_limit');
  assert.throws(() => metricsSchema.parse({ pagespeed_unavailable_reason: 'bogus' }));

  console.log('pagespeed-failure: all passed');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
