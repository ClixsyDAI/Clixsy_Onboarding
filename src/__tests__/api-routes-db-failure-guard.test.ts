// Run: npx tsx src/__tests__/api-routes-db-failure-guard.test.ts (also collected by `npm test`)
//
// Guard so a new API route cannot regress to a 4xx or a bare 500 on a database
// failure: every route.ts under src/app/api must use the shared mapping in
// src/lib/supabase/db-failure.ts, or be listed here as touching no database.
// A route that returns `status: 500` straight after reading a Supabase
// `error` is also refused.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const API_ROOT = path.join(process.cwd(), 'src', 'app', 'api');

const NO_DATABASE: Record<string, string> = {
  'admin/auth/route.ts': 'checks the admin password against an environment variable and sets a cookie; reads no table',
};

function routes(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return routes(full);
    return e.name === 'route.ts' ? [full] : [];
  });
}

const files = routes(API_ROOT);
assert.ok(files.length >= 20, `found the route files (${files.length})`);

const USES_MAPPING = /from\s+['"]@\/lib\/supabase\/db-failure['"]/;
const SUPABASE_ERROR_TO_500 = /if\s*\(\s*\w*[eE]rr(or)?\w*\s*\)\s*\{[\s\S]{0,300}?status:\s*500/;

const missing: string[] = [];
const bare500: string[] = [];
for (const file of files) {
  const rel = path.relative(API_ROOT, file).split(path.sep).join('/');
  const src = fs.readFileSync(file, 'utf8');
  if (NO_DATABASE[rel]) {
    assert.ok(!/createServiceRoleClient|\.from\(/.test(src), `${rel} is listed as database-free but touches Supabase`);
    continue;
  }
  if (!USES_MAPPING.test(src)) missing.push(rel);
  if (SUPABASE_ERROR_TO_500.test(src)) bare500.push(rel);
}

assert.deepEqual(missing, [], `these routes do not use the 503 mapping from @/lib/supabase/db-failure: ${missing.join(', ')}`);
assert.deepEqual(bare500, [], `these routes answer 500 straight after a Supabase error: ${bare500.join(', ')}`);

for (const rel of Object.keys(NO_DATABASE)) {
  assert.ok(files.some((f) => f.split(path.sep).join('/').endsWith(`/${rel}`)), `${rel} still exists (remove it from NO_DATABASE)`);
}

console.log(`api-routes-db-failure-guard: ${files.length} routes checked, all passed`);
