// Run: npx tsx src/__tests__/api-routes-db-failure-guard.test.ts (also collected by `npm test`)
//
// Guard so a server file cannot answer a database failure with anything but the
// shared 503 from src/lib/supabase/db-failure.ts. It reads the syntax tree of
// every server file that builds a response (route handlers, but also helpers in
// src/lib and anywhere else under src), so a helper in another file cannot
// return the 500 a route would not be allowed to.
//
//   A. A 5xx other than 503 may only be answered (a) in a catch, AFTER an
//      `if (isDatabaseFailure(..)) { ..return <the shared 503> }` that dispatches
//      database failures first, (b) in the false branch of a conditional whose
//      test is isDatabaseFailure(), or (c) at a file listed in NON_DB_5XX with a
//      stated reason. A databaseUnavailable() call in some other branch does not
//      count.
//   B. In a function that calls the database, a branch that tests a Supabase
//      error value (`if (error)`, `if (xxxError)`) may only RETURN A RESPONSE built
//      by the shared helper (or a local function that returns it). That also
//      rules out a 4xx or a 200 for a database error, and a hand-built 503. The
//      one exception is the "no row" pairing: `if (err && !isNoRowError(err))`
//      returns the helper, and a later `if (err)` in the same block may then
//      answer 404.
//   C. A status must be a number literal, a conditional of literals, or
//      `auth.status` (requireBearerToken's own 401/503). Arithmetic, a variable
//      or a shorthand hides what is returned.
//   D. Every route.ts imports the shared mapping, or is listed as database-free.
//
// The fixtures at the bottom are the evasive forms; each must be caught.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const SRC_ROOT = path.join(process.cwd(), 'src');
const API_ROOT = path.join(SRC_ROOT, 'app', 'api');

const NO_DATABASE: Record<string, string> = {
  'admin/auth/route.ts': 'checks the admin password against an environment variable and sets a cookie; reads no table',
};

// path (under src/) -> reason. A 5xx in the file is exempt only because it is not a database failure.
const NON_DB_5XX: Record<string, string> = {
  'app/api/admin/auth/route.ts': 'a missing ADMIN_PASSWORD / ADMIN_SESSION_SECRET is a deployment fault, not a database call',
  'app/api/admin/onboarding/sessions/[id]/refire-bridge/route.ts': 'the 502 reports a post-submit half (the Workbook bridge or the Google sheet) that failed upstream; a half that failed on the database is answered with the shared 503 on the lines before it',
  'app/api/admin/onboarding/pin/route.ts': 'pin_envelope_unreadable / pin_envelope_mismatch describe corrupt stored data, deliberately a distinct 500 from the database 503',
};

const HELPERS = new Set(['databaseUnavailable', 'databaseUnavailableWithBody']);

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(full, out);
    else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\.(ts|tsx)$/.test(e.name) && !e.name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

const BUILDS_RESPONSE = /\bNextResponse\b|new\s+Response\s*\(|\bResponse\.json\s*\(/;

const isFunctionLike = (n: ts.Node) =>
  ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n);

function eachShallow(node: ts.Node, visit: (n: ts.Node) => void) {
  const walk = (n: ts.Node) => {
    visit(n);
    if (isFunctionLike(n) && n !== node) return;
    ts.forEachChild(n, walk);
  };
  ts.forEachChild(node, walk);
}

function callsName(node: ts.Node, names: Set<string>): boolean {
  let found = false;
  const walk = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && names.has(n.expression.text)) found = true;
    ts.forEachChild(n, walk);
  };
  walk(node);
  return found;
}

const callsIsDatabaseFailure = (n: ts.Node) => callsName(n, new Set(['isDatabaseFailure']));

/** A statement that always ends by returning (a return, or a block whose last statement is one). */
function alwaysReturns(stmt: ts.Statement): boolean {
  if (ts.isReturnStatement(stmt)) return true;
  if (ts.isBlock(stmt)) return stmt.statements.length > 0 && alwaysReturns(stmt.statements[stmt.statements.length - 1]);
  return false;
}

function returnedExprs(stmt: ts.Node): ts.Expression[] {
  const out: ts.Expression[] = [];
  const walk = (n: ts.Node) => {
    if (ts.isReturnStatement(n) && n.expression) out.push(n.expression);
    if (isFunctionLike(n)) return;
    ts.forEachChild(n, walk);
  };
  walk(stmt);
  return out;
}

/** Local functions whose every return is the shared helper (or another such function). */
function localHelpers(sf: ts.SourceFile): Set<string> {
  const fns = new Map<string, ts.FunctionDeclaration>();
  sf.forEachChild((n) => { if (ts.isFunctionDeclaration(n) && n.name && n.body) fns.set(n.name.text, n); });
  const good = new Set<string>(HELPERS);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, fn] of fns) {
      if (good.has(name)) continue;
      const exprs = returnedExprs(fn.body!);
      const ok = exprs.length > 0 && exprs.every((e) => ts.isCallExpression(e) && ts.isIdentifier(e.expression) && good.has(e.expression.text));
      if (ok) { good.add(name); changed = true; }
    }
  }
  return good;
}

function isResponseExpr(e: ts.Expression): boolean {
  const x = ts.isAwaitExpression(e) ? e.expression : e;
  if (ts.isNewExpression(x) && ts.isIdentifier(x.expression)) return /^(NextResponse|Response)$/.test(x.expression.text);
  if (!ts.isCallExpression(x)) return false;
  const c = x.expression;
  if (ts.isPropertyAccessExpression(c)) return c.name.text === 'json' || (ts.isIdentifier(c.expression) && /^(NextResponse|Response)$/.test(c.expression.text));
  return ts.isIdentifier(c) && (/^json\w*$/i.test(c.text) || HELPERS.has(c.text));
}

const isHelperCall = (e: ts.Expression, helpers: Set<string>): boolean => {
  const x = ts.isAwaitExpression(e) ? e.expression : e;
  return ts.isCallExpression(x) && ts.isIdentifier(x.expression) && helpers.has(x.expression.text);
};

/** A status expression: a literal number, or a conditional whose branches are. */
function statusLiterals(expr: ts.Node): number[] | null {
  if (ts.isNumericLiteral(expr)) return [Number(expr.text)];
  if (ts.isParenthesizedExpression(expr)) return statusLiterals(expr.expression);
  if (ts.isConditionalExpression(expr)) {
    const a = statusLiterals(expr.whenTrue);
    const b = statusLiterals(expr.whenFalse);
    return a && b ? [...a, ...b] : null;
  }
  return null;
}

/** `function jsonError(status, ..) { return NextResponse.json(.., { status }) }`: the shorthand is its own parameter. */
function isJsonErrorHelper(n: ts.Node): boolean {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
    if (ts.isFunctionDeclaration(p)) return p.name?.text === 'jsonError' && p.parameters[0]?.name.getText() === 'status';
  }
  return false;
}

interface Site { node: ts.Node; expr: ts.Node | null; text: string }

/** Every place an HTTP status is set. */
function statusSites(sf: ts.SourceFile): Site[] {
  const sites: Site[] = [];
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
      sites.push({ node: n, expr: n.initializer, text: n.initializer.getText(sf) });
    } else if (ts.isShorthandPropertyAssignment(n) && n.name.text === 'status' && isResponseInit(n)) {
      sites.push({ node: n, expr: null, text: 'status' });
    } else if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'jsonError' && n.arguments[0]) {
      sites.push({ node: n, expr: n.arguments[0], text: n.arguments[0].getText(sf) });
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

/** True when an enclosing catch dispatches database failures before reaching `site`. */
function dispatchedInCatch(site: ts.Node, sf: ts.SourceFile): boolean {
  let child: ts.Node = site;
  for (let p: ts.Node | undefined = site.parent; p; child = p, p = p.parent) {
    if (ts.isConditionalExpression(p) && callsIsDatabaseFailure(p.condition) && p.whenFalse === child) return true;
    if (ts.isBlock(p) || ts.isCaseClause(p) || ts.isDefaultClause(p)) {
      const stmts = ts.isBlock(p) ? p.statements : p.statements;
      for (const stmt of stmts) {
        if (stmt === child || stmt.getStart(sf) >= child.getStart(sf)) break;
        if (ts.isIfStatement(stmt) && callsIsDatabaseFailure(stmt.expression) && alwaysReturns(stmt.thenStatement)) return true;
      }
    }
    if (ts.isCatchClause(p)) return false; // the catch block was the last place to look
    if (isFunctionLike(p)) return false;
  }
  return false;
}

const ERROR_NAME = /^(?:[a-z]\w*)?(?:Err|Error|err|error)$/;

function mentionsErrorValue(test: ts.Node): string | null {
  let name: string | null = null;
  const walk = (n: ts.Node) => {
    if (name) return;
    if (
      ts.isIdentifier(n) && ERROR_NAME.test(n.text) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) &&
      !(ts.isPrefixUnaryExpression(n.parent) && n.parent.operator === ts.SyntaxKind.ExclamationToken) // `!error`: the branch for no error
    ) name = n.text;
    else ts.forEachChild(n, walk);
  };
  walk(test);
  return name;
}

function hasDbCall(fn: ts.Node): boolean {
  let found = false;
  const walk = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ['from', 'rpc'].includes(n.expression.name.text)) found = true;
    ts.forEachChild(n, walk);
  };
  walk(fn);
  return found;
}

const insideCatch = (n: ts.Node) => {
  for (let p = n.parent; p; p = p.parent) {
    if (ts.isCatchClause(p)) return true;
    if (isFunctionLike(p)) return false;
  }
  return false;
};

/** Violations in one source file. `exempt5xx` is true when the file is on NON_DB_5XX. */
export function violations(source: string, exempt5xx: boolean, fileName = 'route.ts'): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const bad: string[] = [];
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const helpers = localHelpers(sf);

  // A + C: every status.
  for (const site of statusSites(sf)) {
    if (site.text === 'auth.status') continue; // requireBearerToken answers only 401 or 503
    if (site.expr === null && isJsonErrorHelper(site.node)) continue; // its callers pass the literal and are checked at the call
    const lits = site.expr ? statusLiterals(site.expr) : null;
    if (lits === null) {
      bad.push(`line ${lineOf(site.node)}: status is not a literal (${site.text.replace(/\s+/g, ' ')}); arithmetic, a variable or a shorthand hides what is returned`);
      continue;
    }
    if (!lits.some((c) => c >= 500 && c !== 503)) continue;
    if (exempt5xx) continue;
    if (!dispatchedInCatch(site.node, sf)) {
      bad.push(`line ${lineOf(site.node)}: 5xx (status: ${site.text}) is not answered after an if (isDatabaseFailure(..)) that returns the shared 503`);
    }
  }

  // B: a Supabase error branch may only return the shared helper's response.
  const visit = (n: ts.Node) => {
    if (isFunctionLike(n) && (n as ts.FunctionLikeDeclaration).body && hasDbCall(n)) {
      eachShallow(n, (m) => {
        if (!ts.isIfStatement(m) || insideCatch(m)) return;
        const name = mentionsErrorValue(m.expression);
        if (!name) return;
        const responses = returnedExprs(m.thenStatement).filter(isResponseExpr);
        if (responses.length === 0) return;
        const notHelper = responses.filter((r) => !isHelperCall(r, helpers));
        if (notHelper.length === 0) return;
        // The no-row pairing: an earlier if in the same block already returned the helper for this error.
        const block = m.parent;
        const earlier = ts.isBlock(block) || ts.isSourceFile(block) ? (block as ts.Block).statements : [];
        const paired = earlier.some(
          (s) => s.getStart(sf) < m.getStart(sf) && ts.isIfStatement(s) && mentionsErrorValue(s.expression) === name && /isNoRowError/.test(s.expression.getText(sf)) &&
            returnedExprs(s.thenStatement).some((r) => isHelperCall(r, helpers)),
        );
        if (!paired) {
          bad.push(`line ${lineOf(notHelper[0])}: the branch for a database error (${name}) returns ${notHelper[0].getText(sf).slice(0, 60).replace(/\s+/g, ' ')} instead of the shared 503 (a 4xx, a 200 or a hand-built 503 hides the failure)`);
        }
      });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return bad;
}

const USES_MAPPING = /from\s+['"]@\/lib\/supabase\/db-failure['"]/;

const rel = (f: string) => path.relative(SRC_ROOT, f).split(path.sep).join('/');
const files = walkFiles(SRC_ROOT).filter((f) => BUILDS_RESPONSE.test(fs.readFileSync(f, 'utf8')));
const routeFiles = walkFiles(API_ROOT).filter((f) => path.basename(f) === 'route.ts');
assert.ok(routeFiles.length >= 20, `found the route files (${routeFiles.length})`);
assert.ok(files.length >= routeFiles.length, 'every route is scanned');
assert.ok(files.some((f) => !f.endsWith('route.ts')), 'files other than route.ts that build a response are scanned too');

const missing: string[] = [];
const bad: string[] = [];
for (const file of files) {
  const src = fs.readFileSync(file, 'utf8');
  const r = rel(file);
  const apiRel = path.relative(API_ROOT, file).split(path.sep).join('/');
  if (NO_DATABASE[apiRel]) {
    assert.ok(!/createServiceRoleClient|\.from\(/.test(src), `${apiRel} is listed as database-free but touches Supabase`);
  } else if (path.basename(file) === 'route.ts' && !USES_MAPPING.test(src)) {
    missing.push(r);
  }
  for (const v of violations(src, Boolean(NON_DB_5XX[r]), path.basename(file))) bad.push(`${r}: ${v}`);
}
assert.deepEqual(missing, [], `these routes do not use the 503 mapping from @/lib/supabase/db-failure: ${missing.join(', ')}`);
assert.deepEqual(bad, [], `responses that do not map a database failure to the shared 503:\n${bad.join('\n')}`);

for (const p of Object.keys(NO_DATABASE)) {
  assert.ok(routeFiles.some((f) => f.split(path.sep).join('/').endsWith(`/${p}`)), `${p} still exists (remove it from the allowlist)`);
}
for (const p of Object.keys(NON_DB_5XX)) {
  assert.ok(files.some((f) => rel(f) === p), `${p} still exists (remove it from the allowlist)`);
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
  'status by arithmetic (400 + 100)': wrap(`  return NextResponse.json({}, { status: 400 + 100 });`),
  'new Response with a 500': wrap(`  return new Response(null, { status: 500 });`),
  'new NextResponse with a 500': wrap(`  return new NextResponse('x', { status: 500 });`),
  'a catch whose databaseUnavailable() is in another branch': wrap(`  try { await db(); } catch (e) {\n    if (other) { return databaseUnavailable(); }\n    return NextResponse.json({ error: 'x' }, { status: 500 });\n  }`),
  'an isDatabaseFailure check that does not return': wrap(`  try { await db(); } catch (e) {\n    if (isDatabaseFailure(e)) { console.error(e); }\n    return NextResponse.json({ error: 'x' }, { status: 500 });\n  }`),
  'a database error answered 404': wrap(`  const { error } = await sb.from('t').select();\n  if (error) return NextResponse.json({ error: 'gone' }, { status: 404 });\n  return NextResponse.json({});`),
  'a database error answered 200': wrap(`  const { error } = await sb.from('t').delete();\n  if (error) { console.error(error); return NextResponse.json({ success: true }); }\n  return NextResponse.json({});`),
  'a database error answered with a hand-built 503': wrap(`  const { error } = await sb.from('t').select();\n  if (error) return NextResponse.json({ error: 'x' }, { status: 503 });\n  return NextResponse.json({});`),
  'a database error answered 404 while another branch uses the helper': wrap(`  const { error } = await sb.from('t').select();\n  if (other) { return databaseUnavailable(); }\n  if (error) { return NextResponse.json({ error: 'gone' }, { status: 404 }); }\n  return NextResponse.json({});`),
};
for (const [name, src] of Object.entries(evasive)) {
  assert.ok(violations(src, false).length > 0, `the guard misses: ${name}`);
}
// A helper in a file other than route.ts is held to the same rules.
assert.ok(
  violations(`export function boom() {\n  return new Response(null, { status: 500 });\n}`, false, 'helper.ts').length > 0,
  'the guard misses: a helper in another file that returns a 500',
);
evasive['a helper in another file that returns a 500'] = '';

const fine: Record<string, string> = {
  'a catch that maps database failures first may keep a 500 for bugs': wrap(`  try { await db(); } catch (e) {\n    if (isDatabaseFailure(e)) return databaseUnavailable();\n    return NextResponse.json({ error: 'bug' }, { status: 500 });\n  }`),
  'a conditional whose test is isDatabaseFailure': wrap(`  try { await db(); } catch (e) {\n    return isDatabaseFailure(e) ? databaseUnavailable() : NextResponse.json({ error: 'bug' }, { status: 500 });\n  }`),
  '4xx conditionals': wrap(`  return NextResponse.json({}, { status: access.lock === 'permanent' ? 423 : 429 });`),
  'the shared 503 for a database error': wrap(`  const { error } = await sb.from('t').select();\n  if (error) return databaseUnavailable();\n  return NextResponse.json({});`),
  'a local function that returns the shared 503': `import { NextResponse } from 'next/server';\nfunction unavailable() { return databaseUnavailable('x'); }\nexport async function GET() {\n  const { error } = await sb.from('t').select();\n  if (error) return unavailable();\n  return NextResponse.json({});\n}`,
  'the no-row pairing (503 for a real error, 404 for no row)': wrap(`  const { error } = await sb.from('t').select().single();\n  if (error && !isNoRowError(error)) return databaseUnavailable();\n  if (error) return NextResponse.json({ error: 'not found' }, { status: 404 });\n  return NextResponse.json({});`),
  'a validation error that is not a database error': wrap(`  const parsed = schema.safeParse(x);\n  if (!parsed.success) return NextResponse.json({ error: parsed.error }, { status: 400 });\n  return NextResponse.json({});`),
};
for (const [name, src] of Object.entries(fine)) {
  assert.deepEqual(violations(src, false), [], `the guard rejects a correct form: ${name}`);
}

console.log(`api-routes-db-failure-guard: ${files.length} server files checked (${routeFiles.length} routes), ${Object.keys(evasive).length} evasive forms caught, ${Object.keys(fine).length} correct forms accepted, all passed`);
