// Run: npx tsx src/__tests__/api-routes-db-failure-guard.test.ts (also collected by `npm test`)
//
// Guard so a new API route cannot regress to a 4xx or a bare 500 on a database
// failure. Every route.ts under src/app/api must
//   1. import the shared mapping from src/lib/supabase/db-failure.ts (or be
//      listed as database-free), and
//   2. answer a 5xx other than 503 ONLY (a) inside a catch clause after it has
//      asked isDatabaseFailure()/databaseUnavailable(), (b) in a conditional
//      whose test is isDatabaseFailure(), or (c) at a site on NON_DB_5XX with a
//      stated reason. Any other 5xx, whatever its form (braceless `if`, `if (!x)`,
//      a status held in a variable, far from the `if`), fails the guard.
// The check reads the syntax tree, not text, so layout cannot hide a site; the
// fixtures at the bottom prove the evasive forms are caught.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const API_ROOT = path.join(process.cwd(), 'src', 'app', 'api');

const NO_DATABASE: Record<string, string> = {
  'admin/auth/route.ts': 'checks the admin password against an environment variable and sets a cookie; reads no table',
};

// route -> reason. A site is exempt only when the file is listed AND the 5xx is
// not a database failure.
const NON_DB_5XX: Record<string, string> = {
  'admin/auth/route.ts': 'a missing ADMIN_PASSWORD / ADMIN_SESSION_SECRET is a deployment fault, not a database call',
  'admin/onboarding/pin/route.ts': 'pin_envelope_unreadable / pin_envelope_mismatch describe corrupt stored data, deliberately a distinct 500 from the database 503 (see jsonDatabaseUnavailable)',
};

const MAPPING_CALLS = new Set(['isDatabaseFailure', 'databaseUnavailable']);

function routes(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return routes(full);
    return e.name === 'route.ts' ? [full] : [];
  });
}

function callsMapping(node: ts.Node): boolean {
  let found = false;
  const walk = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && MAPPING_CALLS.has(n.expression.text)) found = true;
    ts.forEachChild(n, walk);
  };
  walk(node);
  return found;
}

/** Numeric literals reachable in an expression (so `a ? 423 : 429` yields both). */
function literals(expr: ts.Node): number[] {
  const out: number[] = [];
  const walk = (n: ts.Node) => {
    if (ts.isNumericLiteral(n)) out.push(Number(n.text));
    ts.forEachChild(n, walk);
  };
  walk(expr);
  return out;
}

interface Site { node: ts.Node; expr: ts.Node | null; text: string }

/** Every place a response status is set: `status: X`, `{ status }`, `NextResponse.json(b, 500)`, `jsonError(500, ..)`. */
function statusSites(sf: ts.SourceFile): Site[] {
  const sites: Site[] = [];
  // `status` is also a data field (scan status, record status): only the init
  // object of a response call is an HTTP status.
  const isResponseInit = (n: ts.Node): boolean => {
    const lit = n.parent;
    if (!lit || !ts.isObjectLiteralExpression(lit)) return false;
    const call = lit.parent;
    if (!call || !(ts.isCallExpression(call) || ts.isNewExpression(call))) return false;
    if (call.arguments?.indexOf(lit as ts.Expression) === 0) return false;
    const callee = call.expression;
    return (ts.isPropertyAccessExpression(callee) && callee.name.text === 'json') || (ts.isIdentifier(callee) && (callee.text === 'Response' || callee.text === 'NextResponse'));
  };
  const walk = (n: ts.Node) => {
    if (ts.isPropertyAssignment(n) && isResponseInit(n) && (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name)) && n.name.text === 'status') {
      sites.push({ node: n, expr: n.initializer, text: n.getText(sf) });
    } else if (ts.isShorthandPropertyAssignment(n) && n.name.text === 'status' && isResponseInit(n)) {
      sites.push({ node: n, expr: null, text: n.getText(sf) });
    } else if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'jsonError' && n.arguments[0]) {
      sites.push({ node: n, expr: n.arguments[0], text: n.getText(sf).slice(0, 60) });
    } else if (
      ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'json' && n.arguments[1] && !ts.isObjectLiteralExpression(n.arguments[1])
    ) {
      sites.push({ node: n.arguments[1], expr: n.arguments[1], text: n.arguments[1].getText(sf) });
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return sites;
}

/** Violations in one source file. `exempt` is true when the file is on NON_DB_5XX. */
export function violations(source: string, exempt: boolean): string[] {
  const sf = ts.createSourceFile('route.ts', source, ts.ScriptTarget.Latest, true);
  const bad: string[] = [];
  for (const site of statusSites(sf)) {
    const lits = site.expr ? literals(site.expr) : [];
    const line = sf.getLineAndCharacterOfPosition(site.node.getStart(sf)).line + 1;
    if (lits.length === 0) {
      // requireBearerToken's own answer: only ever 401 or 503.
      if (site.text === 'status: auth.status') continue;
      if (!exempt) bad.push(`line ${line}: status is not a literal (${site.text}); a held status hides a 5xx`);
      continue;
    }
    if (!lits.some((c) => c >= 500 && c !== 503)) continue;
    if (exempt) continue;

    let ok = false;
    for (let p: ts.Node | undefined = site.node.parent; p && !ok; p = p.parent) {
      if (ts.isCatchClause(p)) {
        // The mapping must be consulted earlier in the same catch.
        for (const stmt of p.block.statements) {
          if (stmt.getStart(sf) >= site.node.getStart(sf)) break;
          if (callsMapping(stmt)) ok = true;
        }
        break;
      }
      if (ts.isConditionalExpression(p) && callsMapping(p.condition) && p.whenFalse.getStart(sf) <= site.node.getStart(sf) && site.node.getEnd() <= p.whenFalse.getEnd()) ok = true;
    }
    if (!ok) bad.push(`line ${line}: 5xx (${site.text.replace(/\s+/g, ' ')}) is not behind an isDatabaseFailure()/databaseUnavailable() check in a catch`);
  }
  return bad;
}

const USES_MAPPING = /from\s+['"]@\/lib\/supabase\/db-failure['"]/;

const files = routes(API_ROOT);
assert.ok(files.length >= 20, `found the route files (${files.length})`);

const missing: string[] = [];
const bad: string[] = [];
for (const file of files) {
  const rel = path.relative(API_ROOT, file).split(path.sep).join('/');
  const src = fs.readFileSync(file, 'utf8');
  if (NO_DATABASE[rel]) {
    assert.ok(!/createServiceRoleClient|\.from\(/.test(src), `${rel} is listed as database-free but touches Supabase`);
    continue;
  }
  if (!USES_MAPPING.test(src)) missing.push(rel);
  for (const v of violations(src, Boolean(NON_DB_5XX[rel]))) bad.push(`${rel}: ${v}`);
}
assert.deepEqual(missing, [], `these routes do not use the 503 mapping from @/lib/supabase/db-failure: ${missing.join(', ')}`);
assert.deepEqual(bad, [], `5xx responses that are not mapped from a database failure:\n${bad.join('\n')}`);

for (const rel of [...Object.keys(NO_DATABASE), ...Object.keys(NON_DB_5XX)]) {
  assert.ok(files.some((f) => f.split(path.sep).join('/').endsWith(`/${rel}`)), `${rel} still exists (remove it from the allowlist)`);
}

// The guard must itself catch the evasive forms.
const wrap = (body: string) => `import { NextResponse } from 'next/server';\nexport async function GET() {\n${body}\n}`;
const evasive: Record<string, string> = {
  'braceless if': wrap(`  const { error } = await db();\n  if (error) return NextResponse.json({ error: 'x' }, { status: 500 });\n  return NextResponse.json({});`),
  'if (!x)': wrap(`  const x = await db();\n  if (!x) { return NextResponse.json({ error: 'x' }, { status: 500 }); }\n  return NextResponse.json({});`),
  'status in a variable': wrap(`  const code = 500;\n  const { error } = await db();\n  if (error) return NextResponse.json({ error: 'x' }, { status: code });\n  return NextResponse.json({});`),
  'status as the second argument held in a variable': wrap(`  const init = { status: 500 };\n  return NextResponse.json({}, init);`),
  '500 far below the if': wrap(`  const { error } = await db();\n  if (error) {\n${'    // padding\n'.repeat(80)}    return NextResponse.json({ error: 'x' }, { status: 500 });\n  }\n  return NextResponse.json({});`),
  'catch that never asks the mapping': wrap(`  try { await db(); } catch (e) { return NextResponse.json({ error: 'x' }, { status: 500 }); }`),
  'a mapping check AFTER the 500 in the catch': wrap(`  try { await db(); } catch (e) {\n    const r = NextResponse.json({ error: 'x' }, { status: 500 });\n    if (isDatabaseFailure(e)) return databaseUnavailable();\n    return r;\n  }`),
  'shorthand status': wrap(`  const status = 500;\n  return NextResponse.json({}, { status });`),
};
for (const [name, src] of Object.entries(evasive)) {
  assert.ok(violations(src, false).length > 0, `the guard misses: ${name}`);
}
const fine = wrap(`  try { await db(); } catch (e) {\n    if (isDatabaseFailure(e)) return databaseUnavailable();\n    return NextResponse.json({ error: 'bug' }, { status: 500 });\n  }`);
assert.deepEqual(violations(fine, false), [], 'a catch that maps database failures first may keep a 500 for bugs');
assert.deepEqual(violations(wrap(`  return NextResponse.json({}, { status: access.lock === 'permanent' ? 423 : 429 });`), false), [], '4xx conditionals are fine');

console.log(`api-routes-db-failure-guard: ${files.length} routes checked, ${Object.keys(evasive).length} evasive forms caught, all passed`);
