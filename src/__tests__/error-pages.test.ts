// Run: npx tsx src/__tests__/error-pages.test.ts (also collected by `npm test`)

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ErrorPage from '../app/error';
import GlobalError from '../app/global-error';
import NotFound from '../app/not-found';

const boom = Object.assign(new Error('secret stack detail'), { digest: 'abc123' });

{
  const html = renderToStaticMarkup(createElement(ErrorPage, { error: boom, reset: () => {} }));
  assert.match(html, /Something went wrong/);
  assert.match(html, /<button[^>]*>Try again<\/button>/);
  assert.doesNotMatch(html, /secret stack detail|abc123/);
}

{
  let called = 0;
  const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const previous = internals.H;
  internals.H = { useEffect() {} };
  const el = ErrorPage({ error: boom, reset: () => called++ });
  internals.H = previous;
  const button = (function find(node: unknown): { props: { onClick?: () => void } } | null {
    if (!node || typeof node !== 'object') return null;
    const n = node as { type?: unknown; props?: { children?: unknown; onClick?: () => void } };
    if (n.type === 'button') return n as { props: { onClick?: () => void } };
    const kids = n.props?.children;
    for (const k of Array.isArray(kids) ? kids : [kids]) {
      const r = find(k);
      if (r) return r;
    }
    return null;
  })(el);
  assert.ok(button, 'Try again button exists');
  button.props.onClick!();
  assert.equal(called, 1);
}

{
  const html = renderToStaticMarkup(createElement(GlobalError, { error: boom, reset: () => {} }));
  assert.match(html, /^<html lang="en"><head>/);
  assert.match(html, /<link rel="icon" href="\/favicon\.ico"/);
  assert.match(html, /<link rel="icon" href="\/icon\.svg"/);
  assert.match(html, /<link rel="apple-touch-icon" href="\/apple-icon\.png"/);
  assert.match(html, /Try again/);
  assert.doesNotMatch(html, /secret stack detail|abc123/);
  assert.ok(existsSync('public/favicon.ico'));
  assert.ok(existsSync('src/app/icon.svg'));
  assert.ok(existsSync('src/app/apple-icon.png'));
}

{
  const html = renderToStaticMarkup(createElement(NotFound));
  assert.match(html, /Page not found/);
  assert.match(html, /href="\/"/);
}

console.log('error-pages: all passed');
