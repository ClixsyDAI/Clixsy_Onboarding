// Run: npx tsx src/lib/onboarding/edit-after-submit.test.ts (also collected by `npm test`)
//
// Edit after submission (D14.02). Hermetic: global fetch is replaced by a small
// in-memory PostgREST stand-in, so the real routes run against real supabase-js
// calls with no network. The stand-in's record_onboarding_version applies the
// same rules as supabase/migrations/013_onboarding_versions.sql (the SQL itself
// is exercised in a real Postgres engine when the migration is checked).

const SECTIONS_EXPECTED = 11;
let sectionsRun = 0;
function section(title: string) {
  sectionsRun++;
  console.log("\n" + title);
}
let checks = 0;
function assert(cond: boolean, label: string) {
  checks++;
  console.log(`  ${cond ? "PASS" : "FAIL"}  ${label}`);
  if (!cond) process.exitCode = 1;
}

process.env.NEXT_PUBLIC_SUPABASE_URL = "http://stub.supabase.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "stub-service-role-key-for-the-edit-after-submit-test";

type Row = Record<string, unknown>;
type Call = { method: string; host: string; path: string; search: string; body: string };

let db: Record<string, Row[]> = {};
let calls: Call[] = [];
let rpcCalls: Record<string, unknown>[] = [];
let rpcFails = false;
let failWrites = new Set<string>();

const SESSION_ID = "3f6b1a2c-0000-4000-8000-000000000001";
const CLIENT_ID = "a1c4e9d2-0000-4000-8000-000000000002";
const TOKEN = "tok-edit-after-submit";
const TEST_WORKBOOK = "test-0123456789abcdef";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function likeToRegExp(pattern: string) {
  return new RegExp("^" + pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*") + "$");
}

function matches(row: Row, filters: [string, string][]) {
  return filters.every(([col, expr]) => {
    const val = row[col];
    if (expr.startsWith("eq.")) return String(val) === expr.slice(3);
    if (expr.startsWith("in.(")) {
      return expr
        .slice(4, -1)
        .split(",")
        .map((x) => x.replace(/^"|"$/g, ""))
        .includes(String(val));
    }
    if (expr.startsWith("like.")) return typeof val === "string" && likeToRegExp(expr.slice(5)).test(val);
    throw new Error(`stub: unsupported filter ${col}=${expr}`);
  });
}

function rpcRecordVersion(params: Record<string, unknown>) {
  const sessionId = String(params.p_session_id);
  const kind = String(params.p_kind);
  const session = (db.onboarding_sessions ?? []).find((s) => s.id === sessionId);
  if (!session) return json({ message: "session not found", code: "P0001" }, 400);
  const client = (db.clients ?? []).find((c) => c.id === session.client_id);
  const versions = (db.onboarding_versions ??= []).filter((v) => v.session_id === sessionId);
  const prev = versions.sort((a, b) => Number(b.version) - Number(a.version))[0];
  if (kind !== "submission" && !prev) return json(null);
  const snapshot: Row = {};
  (db.onboarding_answers ?? [])
    .filter((a) => a.session_id === sessionId)
    .forEach((a) => {
      snapshot[String(a.step_key)] = a.answers;
    });
  const changed = diffAnswersRef!((prev?.snapshot as Row) ?? {}, snapshot);
  if (kind !== "submission" && changed.length === 0) return json(null);
  const version = Number(prev?.version ?? 0) + 1;
  db.onboarding_versions.push({
    session_id: sessionId,
    client_id: session.client_id,
    workbook_id: client?.workbook_id ?? null,
    version,
    kind,
    actor_type: params.p_actor_type,
    actor: params.p_actor,
    changed_fields: changed,
    snapshot,
    note: params.p_note ?? null,
    is_test: String(client?.workbook_id ?? "").startsWith("test-"),
  });
  return json(version);
}

let diffAnswersRef: ((a: Row, b: Row) => unknown[]) | null = null;

function installStub() {
  calls = [];
  rpcCalls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url);
    const method = (init?.method ?? "GET").toUpperCase();
    const bodyText = typeof init?.body === "string" ? init.body : "";
    calls.push({ method, host: url.host, path: url.pathname, search: url.search, body: bodyText });
    if (url.host !== "stub.supabase.test") return json({ outward: true });

    const name = /\/rest\/v1\/(.+)$/.exec(url.pathname)?.[1] ?? "";
    if (name.startsWith("rpc/")) {
      rpcCalls.push(JSON.parse(bodyText));
      if (rpcFails) return json({ message: "function does not exist", code: "42883" }, 404);
      return rpcRecordVersion(JSON.parse(bodyText));
    }
    if (method !== "GET" && method !== "HEAD" && failWrites.has(name)) {
      return json({ message: "stub write failure", code: "XX000" }, 500);
    }
    const table = (db[name] ??= []);
    const filters: [string, string][] = [];
    for (const [k, v] of url.searchParams) {
      if (["select", "order", "limit", "offset", "on_conflict", "columns"].includes(k)) continue;
      filters.push([k, v]);
    }
    const headers = new Headers(init?.headers);
    const wantsObject = headers.get("accept")?.includes("pgrst.object") ?? false;
    const prefer = headers.get("prefer") ?? "";
    const respond = (rows: Row[], status: number) => {
      if (wantsObject) {
        return rows.length === 1
          ? json(rows[0], status)
          : json({ code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned", details: `${rows.length} rows` }, 406);
      }
      return json(rows, status);
    };

    if (method === "HEAD") {
      return new Response(null, { status: 200, headers: { "content-range": `*/${table.filter((r) => matches(r, filters)).length}` } });
    }
    if (method === "GET") return respond(table.filter((r) => matches(r, filters)), 200);
    if (method === "POST") {
      const incoming = JSON.parse(bodyText) as Row | Row[];
      const rows = Array.isArray(incoming) ? incoming : [incoming];
      const out: Row[] = [];
      const conflict = url.searchParams.get("on_conflict")?.split(",");
      for (const row of rows) {
        const existing = conflict && prefer.includes("merge-duplicates") ? table.find((t) => conflict.every((c) => t[c] === row[c])) : undefined;
        if (existing) {
          Object.assign(existing, row);
          out.push(existing);
        } else {
          const created = { id: `stub-${name}-${table.length + 1}`, ...row };
          table.push(created);
          out.push(created);
        }
      }
      return prefer.includes("return=representation") ? respond(out, 201) : new Response(null, { status: 201 });
    }
    if (method === "PATCH") {
      const hit = table.filter((r) => matches(r, filters));
      hit.forEach((r) => Object.assign(r, JSON.parse(bodyText)));
      return prefer.includes("return=representation") ? respond(hit, 200) : new Response(null, { status: 204 });
    }
    if (method === "DELETE") {
      const hit = table.filter((r) => matches(r, filters));
      db[name] = table.filter((r) => !hit.includes(r));
      return prefer.includes("return=representation") ? respond(hit, 200) : new Response(null, { status: 204 });
    }
    throw new Error(`stub: unsupported ${method} ${url.pathname}`);
  }) as typeof fetch;
}

function seed(opts: { workbookId?: string; flow?: "v1" | "v2"; status?: string; vertical?: string } = {}) {
  rpcFails = false;
  failWrites = new Set();
  db = {
    clients: [{ id: CLIENT_ID, workbook_id: opts.workbookId ?? TEST_WORKBOOK, client_name: "TEST onboarding" }],
    onboarding_sessions: [
      {
        id: SESSION_ID,
        client_id: CLIENT_ID,
        token: TOKEN,
        status: opts.status ?? "submitted",
        flow_version: opts.flow ?? "v2",
        current_step: 12,
        submitted_at: "2026-12-01T00:00:00.000Z",
        last_saved_at: "2026-12-01T00:00:00.000Z",
        vertical: opts.vertical ?? "law_firm",
        pin_hash: null,
        pin_attempts: 0,
        pin_lockout_until: null,
        pin_locked_at: null,
      },
    ],
    onboarding_answers: [
      {
        id: "ans-1",
        session_id: SESSION_ID,
        step_key: "primary_contact",
        completed: true,
        answers: {
          website_url: "https://old.example",
          main_contact_name: "Pat Smith",
          main_contact_title: "Owner",
          main_contact_email: "pat@example.com",
          main_contact_phone: "555-0100",
        },
      },
      {
        id: "ans-2",
        session_id: SESSION_ID,
        step_key: "business_overview",
        completed: true,
        answers: { business_name: "Old Co", business_phone: "555-0101", physical_address: "1 Main St" },
      },
      { id: "ans-3", session_id: SESSION_ID, step_key: "goals_strategy", completed: true, answers: { success_definition: "More calls" } },
      { id: "ans-4", session_id: SESSION_ID, step_key: "access_checklist", completed: true, answers: { ga_access_status: "later", gsc_access_status: "later" } },
      { id: "ans-5", session_id: SESSION_ID, step_key: "submit", completed: true, answers: { confirm_accuracy: true } },
    ],
    onboarding_answer_drafts: [],
    onboarding_versions: [],
    onboarding_audit_events: [],
    admin_activity_log: [],
  };
  // v1 of the first submission
  db.onboarding_versions.push({
    session_id: SESSION_ID,
    client_id: CLIENT_ID,
    workbook_id: opts.workbookId ?? TEST_WORKBOOK,
    version: 1,
    kind: "submission",
    actor_type: "client",
    actor: "client",
    changed_fields: [],
    snapshot: Object.fromEntries(db.onboarding_answers.map((a) => [a.step_key as string, a.answers])),
    note: null,
    is_test: String(opts.workbookId ?? TEST_WORKBOOK).startsWith("test-"),
  });
}

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  }) as unknown as import("next/server").NextRequest;
}

const writesTo = (...methods: string[]) =>
  calls.filter((c) => c.host === "stub.supabase.test" && methods.includes(c.method)).map((c) => /\/rest\/v1\/([a-z_/]+)/.exec(c.path)?.[1] ?? c.path);

const answerOf = (step: string) => (db.onboarding_answers.find((a) => a.step_key === step)?.answers ?? {}) as Row;
const draftOf = (step: string) => db.onboarding_answer_drafts.find((d) => d.step_key === step);

async function main() {
  console.log(`[[SUITE-CONTRACT]] sections=${SECTIONS_EXPECTED}`);
  const realFetch = globalThis.fetch;
  const origLog = console.log;
  const quiet = async <T>(run: () => Promise<T>): Promise<T> => {
    const o = { warn: console.warn, error: console.error };
    console.warn = () => {};
    console.error = () => {};
    try {
      return await run();
    } finally {
      console.warn = o.warn;
      console.error = o.error;
    }
  };

  try {
    const { diffAnswers } = await import("./answer-diff");
    diffAnswersRef = diffAnswers as (a: Row, b: Row) => unknown[];
    const saveStep = (await import("../../app/api/public/onboarding/save-step/route")).POST;
    const resubmit = (await import("../../app/api/public/onboarding/resubmit/route")).POST;
    const updateAccess = (await import("../../app/api/public/onboarding/update-access/route")).POST;
    const { signAmBypass } = await import("./am-bypass");
    const { mergeDraftsOverAnswers } = await import("./wizard-state");

    section("1. save-step on a submitted v2 session writes a draft, never the answers.");
    {
      installStub();
      seed();
      const before = JSON.stringify(db.onboarding_answers);
      const res = await saveStep(
        post("/api/public/onboarding/save-step", {
          token: TOKEN,
          stepKey: "business_overview",
          stepIndex: 2,
          answers: { business_name: "New Co", business_phone: "555-0199", physical_address: "1 Main St" },
          completed: true,
        }),
      );
      assert(res.status === 200, "200");
      assert(JSON.stringify(db.onboarding_answers) === before, "onboarding_answers is untouched");
      assert((draftOf("business_overview")?.answers as Row)?.business_name === "New Co", "the draft holds the new answers");
      const sess = db.onboarding_sessions[0];
      assert(sess.status === "submitted" && sess.current_step === 12 && sess.submitted_at === "2026-12-01T00:00:00.000Z", "status, current_step and submitted_at unchanged");
      assert(writesTo("POST", "PATCH", "DELETE").join(",") === "onboarding_answer_drafts", "the only write is the draft upsert");

      installStub();
      const bad = await saveStep(
        post("/api/public/onboarding/save-step", {
          token: TOKEN,
          stepKey: "primary_contact",
          stepIndex: 0,
          answers: { website_url: "", main_contact_name: "Pat" },
          completed: true,
        }),
      );
      const badBody = (await bad.json()) as { validationErrors?: Record<string, string> };
      assert(bad.status === 400 && !!badBody.validationErrors?.website_url, "same validation as the normal flow: 400 with field errors");
      assert(writesTo("POST", "PATCH", "DELETE").length === 0, "and nothing is written");

      installStub();
      const unknown = await saveStep(post("/api/public/onboarding/save-step", { token: TOKEN, stepKey: "not_a_step", stepIndex: 0, answers: { a: 1 }, completed: false }));
      assert(unknown.status === 400, "an unknown step key is refused");
      const review = await saveStep(post("/api/public/onboarding/save-step", { token: TOKEN, stepKey: "review", stepIndex: 10, answers: { a: 1 }, completed: false }));
      assert(review.status === 400, "the review step is refused");

      installStub();
      seed({ flow: "v1" });
      const v1 = await saveStep(post("/api/public/onboarding/save-step", { token: TOKEN, stepKey: "business_basics", stepIndex: 0, answers: { a: 1 }, completed: false }));
      assert(v1.status === 400 && writesTo("POST", "PATCH", "DELETE").length === 0, "a submitted v1 session keeps today's 400");

      installStub();
      seed({ status: "in_progress" });
      db.onboarding_sessions[0].current_step = 1;
      const open = await saveStep(post("/api/public/onboarding/save-step", { token: TOKEN, stepKey: "goals_strategy", stepIndex: 1, answers: { success_definition: "More calls" }, completed: true }));
      assert(open.status === 200 && writesTo("POST").includes("onboarding_answers") && !writesTo("POST").includes("onboarding_answer_drafts"), "control: an unsubmitted session still writes onboarding_answers");
    }

    section("2. mergeDraftsOverAnswers puts each draft over its step.");
    {
      const merged = mergeDraftsOverAnswers(
        { a: { answers: { x: 1, y: 2 }, completed: true }, b: { answers: { z: 3 }, completed: false } },
        { a: { x: 9 }, c: { w: 1 } },
      );
      assert(JSON.stringify(merged.a) === JSON.stringify({ answers: { x: 9 }, completed: true }), "a draft replaces its step's answers whole and keeps completed");
      assert(JSON.stringify(merged.b) === JSON.stringify({ answers: { z: 3 }, completed: false }), "a step without a draft is untouched");
      assert(JSON.stringify(merged.c) === JSON.stringify({ answers: { w: 1 }, completed: false }), "a draft with no saved row opens not completed");
    }

    section("3. resubmit copies drafts into the answers and records version 2 with the right diff.");
    {
      installStub();
      seed();
      const drafts: [string, Row][] = [
        ["business_overview", { business_name: "New Co", business_phone: "555-0199", physical_address: "1 Main St" }],
        ["goals_strategy", { success_definition: "More booked consultations" }],
      ];
      drafts.forEach(([step_key, answers]) => db.onboarding_answer_drafts.push({ session_id: SESSION_ID, step_key, answers }));
      const res = await resubmit(post("/api/public/onboarding/resubmit", { token: TOKEN }));
      const body = (await res.json()) as { success?: boolean; version?: number; changedFields?: string[] };
      assert(res.status === 200 && body.success === true && body.version === 2, `200, version 2 (got ${res.status} ${JSON.stringify(body)})`);
      assert(answerOf("business_overview").business_name === "New Co" && answerOf("goals_strategy").success_definition === "More booked consultations", "the Workbook's source (onboarding_answers) has the new values");
      assert(db.onboarding_answers.every((a) => a.completed === true), "every answer row is still completed");
      assert(db.onboarding_answer_drafts.length === 0, "the drafts are deleted");
      const sess = db.onboarding_sessions[0];
      assert(sess.status === "submitted" && sess.current_step === 12 && sess.submitted_at === "2026-12-01T00:00:00.000Z", "status, current_step and submitted_at unchanged");
      assert(
        JSON.stringify(body.changedFields) === JSON.stringify(["business_overview.business_name", "business_overview.business_phone", "goals_strategy.success_definition"]),
        "response lists the three changed fields",
      );
      assert(rpcCalls.length === 1 && rpcCalls[0].p_kind === "submission" && rpcCalls[0].p_actor_type === "client", "one record_onboarding_version call: submission, client");
      const v2 = db.onboarding_versions.find((v) => v.version === 2);
      const paths = ((v2?.changed_fields ?? []) as { path: string }[]).map((c) => c.path);
      assert(paths.length === 3 && paths.includes("business_overview.business_name"), "version 2 records the three changed fields");
      assert(db.onboarding_versions.filter((v) => v.version === 1).length === 1, "version 1 is still there, unchanged");
      const audit = db.onboarding_audit_events.find((e) => e.event_type === "session_resubmitted");
      assert(!!audit && (audit.payload as Row | undefined) !== undefined, "a session_resubmitted audit event is written");
      assert(JSON.stringify((audit?.payload as Row)?.changedFields) === JSON.stringify(paths), "the audit event carries the changed paths");
    }

    section("4. resubmit makes no outward call and writes nothing outside the answers, drafts, version and audit.");
    {
      installStub();
      seed();
      db.onboarding_answer_drafts.push({ session_id: SESSION_ID, step_key: "goals_strategy", answers: { success_definition: "New goal" } });
      await resubmit(post("/api/public/onboarding/resubmit", { token: TOKEN }));
      const outward = calls.filter((c) => c.host !== "stub.supabase.test");
      assert(outward.length === 0, "no request to the Workbook, Google, Make, ClickUp or Basecamp");
      const writes = new Set(writesTo("POST", "PATCH", "DELETE"));
      const allowed = new Set(["onboarding_answers", "onboarding_answer_drafts", "rpc/record_onboarding_version", "onboarding_audit_events"]);
      assert([...writes].every((w) => allowed.has(w)), `only the answers, drafts, version function and audit are written (got ${[...writes].join(",")})`);
      assert(!writes.has("onboarding_sessions") && !writes.has("pm_tracker_pushes") && !writes.has("admin_activity_log"), "no session, push-ledger or activity-log write without an identity change");
      const src = (await import("node:fs")).readFileSync(new URL("../../app/api/public/onboarding/resubmit/route.ts", import.meta.url), "utf8");
      assert(!/fireDashboardClientBridge|exportSubmissionToSheet|dashboard-bridge|sheet-export/.test(src), "the route does not import the bridge or the sheet export");
    }

    section("5. resubmit validates drafts and required steps, and refuses the wrong state.");
    {
      installStub();
      seed();
      db.onboarding_answer_drafts.push(
        { session_id: SESSION_ID, step_key: "goals_strategy", answers: { success_definition: "Fine" } },
        { session_id: SESSION_ID, step_key: "business_overview", answers: { business_name: "", business_phone: "1", physical_address: "x" } },
      );
      const res = await resubmit(post("/api/public/onboarding/resubmit", { token: TOKEN }));
      const body = (await res.json()) as { stepKey?: string; validationErrors?: Record<string, string> };
      assert(res.status === 400 && body.stepKey === "business_overview" && !!body.validationErrors?.business_name, "an invalid drafted step is a 400 naming the step and field");
      assert(answerOf("goals_strategy").success_definition === "More calls" && db.onboarding_answer_drafts.length === 2, "nothing is copied and the drafts stay");
      assert(rpcCalls.length === 0, "no version recorded");

      installStub();
      seed();
      db.onboarding_answers.find((a) => a.step_key === "primary_contact")!.completed = false;
      const required = await resubmit(post("/api/public/onboarding/resubmit", { token: TOKEN }));
      const requiredBody = (await required.json()) as { missingSteps?: string[] };
      assert(required.status === 400 && requiredBody.missingSteps?.join() === "primary_contact", "a required step that is not complete is a 400");

      installStub();
      seed({ status: "in_progress" });
      const notSubmitted = await resubmit(post("/api/public/onboarding/resubmit", { token: TOKEN }));
      assert(notSubmitted.status === 400, "a session that is not submitted is refused");
      installStub();
      seed({ flow: "v1" });
      assert((await resubmit(post("/api/public/onboarding/resubmit", { token: TOKEN }))).status === 400, "a v1 session is refused");
      installStub();
      seed();
      assert((await resubmit(post("/api/public/onboarding/resubmit", { token: "nope" }))).status === 404, "an unknown token is a 404");
      assert((await resubmit(post("/api/public/onboarding/resubmit", {}))).status === 400, "a missing token is a 400");

      installStub();
      seed();
      failWrites.add("onboarding_answers");
      const failing = await quiet(() => resubmit(post("/api/public/onboarding/resubmit", { token: TOKEN })));
      assert(failing.status === 200, "an empty resubmission (no drafts) is still a submission");
      db.onboarding_answer_drafts.push({ session_id: SESSION_ID, step_key: "goals_strategy", answers: { success_definition: "X" } });
      const copyFail = await quiet(() => resubmit(post("/api/public/onboarding/resubmit", { token: TOKEN })));
      assert(copyFail.status === 503 && db.onboarding_answer_drafts.length === 1, "a failed copy is a 503 and the drafts are kept for a retry");
    }

    section("6. a changed business name or website is logged for review; the roster is not touched.");
    {
      installStub();
      seed();
      db.onboarding_answer_drafts.push(
        { session_id: SESSION_ID, step_key: "business_overview", answers: { business_name: "Brand New Co", business_phone: "555-0101", physical_address: "1 Main St" } },
        { session_id: SESSION_ID, step_key: "primary_contact", answers: { ...answerOf("primary_contact"), website_url: "https://new.example" } },
      );
      await resubmit(post("/api/public/onboarding/resubmit", { token: TOKEN }));
      assert(db.admin_activity_log.length === 1, "exactly one admin_activity_log row");
      const row = db.admin_activity_log[0];
      assert(row.action === "onboarding.resubmit_identity_change" && row.target_type === "client" && row.result === "ok", "action, target_type and result");
      assert(row.target_workbook_id === TEST_WORKBOOK && row.target_name === "TEST onboarding", "target workbook id and name");
      assert(row.actor_email === null && row.actor_role === null && row.correlation_id === null, "no actor, like the Workbook's other machine paths");
      const detail = row.detail as { test: boolean; version: number; changes: { field: string; before: unknown; after: unknown }[] };
      assert(detail.test === true && detail.version === 2, "detail.test is true for a test client, with the version");
      const byField = Object.fromEntries(detail.changes.map((c) => [c.field, c]));
      assert(byField.business_name?.before === "Old Co" && byField.business_name?.after === "Brand New Co", "business name before and after");
      assert(byField.website_url?.before === "https://old.example" && byField.website_url?.after === "https://new.example", "website before and after");
      assert(!writesTo("PATCH").includes("clients") && !writesTo("POST", "PATCH", "DELETE").includes("clients"), "the clients (roster) row is not written");

      installStub();
      seed({ workbookId: "AbC123xyz" });
      db.onboarding_answer_drafts.push({ session_id: SESSION_ID, step_key: "business_overview", answers: { business_name: "Real Co 2", business_phone: "555-0101", physical_address: "1 Main St" } });
      await resubmit(post("/api/public/onboarding/resubmit", { token: TOKEN }));
      assert((db.admin_activity_log[0]?.detail as { test: boolean }).test === false, "detail.test is false for a real client");

      installStub();
      seed();
      db.onboarding_answer_drafts.push({ session_id: SESSION_ID, step_key: "business_overview", answers: { business_name: "Old Co  ", business_phone: "555-0101", physical_address: "1 Main St" } });
      await resubmit(post("/api/public/onboarding/resubmit", { token: TOKEN }));
      assert(db.admin_activity_log.length === 0, "a whitespace-only change to the name is not logged");

      installStub();
      seed();
      failWrites.add("admin_activity_log");
      db.onboarding_answer_drafts.push({ session_id: SESSION_ID, step_key: "business_overview", answers: { business_name: "Another Co", business_phone: "555-0101", physical_address: "1 Main St" } });
      const res = await quiet(() => resubmit(post("/api/public/onboarding/resubmit", { token: TOKEN })));
      assert(res.status === 503 && db.onboarding_answer_drafts.length === 1, "a review alert that cannot be written answers 503 and keeps the drafts");
      failWrites.delete("admin_activity_log");
      const retried = await resubmit(post("/api/public/onboarding/resubmit", { token: TOKEN }));
      assert(retried.status === 200 && answerOf("business_overview").business_name === "Another Co" && db.admin_activity_log.length === 1, "the retry succeeds and writes the alert");
    }

    section("7. versions: the AM link is recorded as 'am', a failing version write on a resubmission is a 503 the retry recovers, and it never fails an access save.");
    {
      installStub();
      seed();
      db.onboarding_answer_drafts.push({ session_id: SESSION_ID, step_key: "goals_strategy", answers: { success_definition: "Via AM" } });
      const res = await resubmit(post("/api/public/onboarding/resubmit", { token: TOKEN }, { "x-am-bypass": signAmBypass(SESSION_ID) }));
      assert(res.status === 200 && rpcCalls[0]?.p_actor_type === "am", "an AM-link resubmission is actor_type am");
      assert(rpcCalls[0]?.p_actor === "am-link" && !JSON.stringify(db.onboarding_audit_events).includes("amId"), "an old link (no identity) records plain am-link and no amId");

      const AM_EMAIL = "am.person@clixsy.com";
      const identityDraft = { session_id: SESSION_ID, step_key: "business_overview", answers: { business_name: "Brand New Co", business_phone: "555-0101", physical_address: "1 Main St" } };
      installStub();
      seed();
      db.onboarding_answer_drafts.push({ ...identityDraft });
      const viaNew = await resubmit(
        post("/api/public/onboarding/resubmit", { token: TOKEN }, { "x-am-bypass": signAmBypass(SESSION_ID, AM_EMAIL), "x-am-id": AM_EMAIL }),
      );
      assert(viaNew.status === 200 && rpcCalls[0]?.p_actor_type === "am" && rpcCalls[0]?.p_actor === `am-link:${AM_EMAIL}`, "a new AM link records the verified email in the version actor");
      const newAudit = db.onboarding_audit_events.find((e) => e.event_type === "session_resubmitted");
      assert(JSON.stringify(newAudit?.detail ?? newAudit?.event_data ?? newAudit).includes(`"amId":"${AM_EMAIL}"`), "the session_resubmitted audit event carries amId");
      assert(db.admin_activity_log.length === 1 && (db.admin_activity_log[0].detail as Row).amId === AM_EMAIL, "the review activity-log row carries amId");

      installStub();
      seed();
      db.onboarding_answer_drafts.push({ ...identityDraft });
      const tampered = await resubmit(
        post("/api/public/onboarding/resubmit", { token: TOKEN }, { "x-am-bypass": signAmBypass(SESSION_ID, AM_EMAIL), "x-am-id": "someone.else@clixsy.com" }),
      );
      assert(
        tampered.status === 200 && rpcCalls[0]?.p_actor_type === "client" && !JSON.stringify(db).includes("someone.else") && !JSON.stringify(db.onboarding_audit_events).includes("amId"),
        "a tampered amid is not a bypass (like a bad signature; on a PIN-set session it needs the PIN): the identity is never recorded, the request is treated as the client's own",
      );

      installStub();
      seed();
      db.onboarding_answer_drafts.push({ ...identityDraft });
      const client = await resubmit(post("/api/public/onboarding/resubmit", { token: TOKEN }));
      assert(client.status === 200 && rpcCalls[0]?.p_actor_type === "client" && rpcCalls[0]?.p_actor === "client", "a client's own resubmission records the client actor");
      const clientAudit = db.onboarding_audit_events.find((e) => e.event_type === "session_resubmitted");
      assert(!JSON.stringify(clientAudit).includes("amId") && JSON.stringify(clientAudit).includes('"viaAmBypass":false'), "and its audit event has no amId");
      assert(db.admin_activity_log.length === 1 && !("amId" in (db.admin_activity_log[0].detail as Row)), "and its review row has no amId");

      installStub();
      seed();
      rpcFails = true;
      db.onboarding_answer_drafts.push({ session_id: SESSION_ID, step_key: "goals_strategy", answers: { success_definition: "Version fails" } });
      const failed = await quiet(() => resubmit(post("/api/public/onboarding/resubmit", { token: TOKEN })));
      assert(failed.status === 503 && failed.headers.get("retry-after") !== null, "resubmit answers 503 with a retry hint when the version cannot be written, so the base for the next merge is never lost silently");
      assert(answerOf("goals_strategy").success_definition === "Version fails", "the answers are saved");
      assert(db.onboarding_audit_events.some((e) => e.event_type === "version_write_failed"), "the failure is audited");
      rpcFails = false;
      const retried = await resubmit(post("/api/public/onboarding/resubmit", { token: TOKEN }));
      const retriedBody = (await retried.json()) as { success?: boolean; version?: number | null };
      assert(retried.status === 200 && retriedBody.success === true && typeof retriedBody.version === "number", "the retry records the version and succeeds");

      installStub();
      seed();
      const access = await updateAccess(post("/api/public/onboarding/update-access", { token: TOKEN, answers: { ga_access_status: "done", gsc_access_status: "later", injected: "x" } }));
      assert(access.status === 200, "update-access saves");
      assert(rpcCalls.length === 1 && rpcCalls[0].p_kind === "access_update" && rpcCalls[0].p_actor_type === "client", "and records an access_update version");
      assert(answerOf("access_checklist").ga_access_status === "done" && !("injected" in answerOf("access_checklist")), "the allowlist still holds");
      const v2 = db.onboarding_versions.find((v) => v.version === 2);
      assert(v2?.kind === "access_update" && ((v2.changed_fields as { path: string }[])[0]?.path === "access_checklist.ga_access_status"), "the version is marked as an access update with the changed field");
      const accessAudit = db.onboarding_audit_events.find((e) => e.event_type === "client_post_submit");
      assert(JSON.stringify((accessAudit?.payload as { changedFields?: string[] } | undefined)?.changedFields) === JSON.stringify(["ga_access_status"]), "the audit event lists only the field that changed");

      installStub();
      seed();
      const unchanged = await updateAccess(post("/api/public/onboarding/update-access", { token: TOKEN, answers: { ga_access_status: "later" } }));
      assert(unchanged.status === 200 && db.onboarding_versions.length === 1, "an access save that changes nothing adds no version");
      assert(!db.onboarding_audit_events.some((e) => e.event_type === "client_post_submit"), "and writes no client_post_submit audit event");

      installStub();
      seed();
      rpcFails = true;
      const tolerant = await quiet(() => updateAccess(post("/api/public/onboarding/update-access", { token: TOKEN, answers: { ga_access_status: "done" } })));
      assert(tolerant.status === 200 && answerOf("access_checklist").ga_access_status === "done", "a failing version write never fails the access save");
      assert(db.onboarding_audit_events.some((e) => e.event_type === "version_write_failed"), "and is audited");

      installStub();
      seed();
      db.onboarding_answer_drafts.push({ session_id: SESSION_ID, step_key: "access_checklist", answers: { ga_access_status: "later", gsc_access_status: "later", wordpress_access_status: "need_help" } });
      await updateAccess(post("/api/public/onboarding/update-access", { token: TOKEN, answers: { ga_access_status: "done" } }));
      const draft = draftOf("access_checklist")?.answers as Row;
      assert(draft?.ga_access_status === "done" && draft?.wordpress_access_status === "need_help", "a pending access draft gets the saved status so a resubmit cannot revert it");
    }

    section("8. the access footnote reads right in each context.");
    {
      const React = await import("react");
      const { renderToStaticMarkup } = await import("react-dom/server");
      const mod = await import("../../components/onboarding/AccessChecklistStep");
      const render = (afterSubmission: boolean) =>
        renderToStaticMarkup(React.createElement(mod.default, { values: {}, errors: {}, onChange: () => {}, afterSubmission }));
      const inForm = render(false);
      const after = render(true);
      assert(inForm.includes("at any time before submitting"), "in the form: the original wording");
      assert(!after.includes("before submitting") && !after.includes("at any time before"), "after submission: nothing about submitting first");
      assert(after.includes(mod.ACCESS_FOOTNOTE.afterSubmission), "after submission: the post-submit wording");
      const view = (await import("node:fs")).readFileSync(new URL("../../components/onboarding/PostSubmitAccessView.tsx", import.meta.url), "utf8");
      assert(/<AccessChecklistStep[^>]*afterSubmission/.test(view), "the post-submit page asks for the post-submit wording");
      const wizard = (await import("node:fs")).readFileSync(new URL("../../components/onboarding/Wizard.tsx", import.meta.url), "utf8");
      assert(!/<AccessChecklistStep[^>]*afterSubmission/.test(wizard), "the in-form step does not");
    }

    section("9. the thank-you page offers editing for v2 only, and the wizard opens in edit mode.");
    {
      const React = await import("react");
      const { renderToStaticMarkup } = await import("react-dom/server");
      const ThankYou = (await import("../../components/onboarding/ThankYou")).default;
      const thanks = (props: Record<string, unknown>) =>
        renderToStaticMarkup(React.createElement(ThankYou, { companyName: "Acme", accountManagerName: "Sam", token: "tok1", ...props }));
      const v2 = thanks({ flowVersion: "v2", amToken: "sig" });
      assert(v2.includes("Edit your answers") && v2.includes('href="/onboarding/tok1?view=edit&amp;am=sig"'), "v2: an 'Edit your answers' link to ?view=edit, carrying ?am=");
      assert(v2.includes("Update account access") && v2.includes("view=access"), "v2: the access link is still there");
      assert(!v2.includes("Your changes were received"), "no confirmation on a plain first visit");
      assert(thanks({ flowVersion: "v2" }).includes('href="/onboarding/tok1?view=edit"'), "no am param when there is none");
      const v1 = thanks({ flowVersion: "v1" });
      assert(!v1.includes("Edit your answers") && !v1.includes("Update account access"), "v1 keeps today's page: neither link");
      assert(thanks({ flowVersion: "v2", changesReceived: true }).includes("Your changes were received"), "after a resubmission: the confirmation");

      const Wizard = (await import("../../components/onboarding/Wizard")).default;
      const wizard = (editMode: boolean) =>
        renderToStaticMarkup(
          React.createElement(Wizard, {
            token: "tok1",
            initialStep: 0,
            initialAnswers: { primary_contact: { answers: { website_url: "https://old.example" }, completed: true } },
            sessionStatus: "submitted",
            flowVersion: "v2",
            editMode,
          }),
        );
      const editing = wizard(true);
      assert(editing.includes("You are editing your submitted answers") && editing.includes("Leave without submitting"), "edit mode: the form opens with the editing notice and a way out");
      assert(editing.includes("https://old.example"), "edit mode: the saved answers are shown");
      assert(!editing.includes("Analyze my site") && !editing.includes("Thank you"), "edit mode: no site scan trigger, and not the thank-you page");
      assert(wizard(false).includes("Thanks") || wizard(false).includes("onboarding details"), "without edit mode a submitted session still shows the thank-you page");
      const afterSubmit = wizard(false);
      assert(afterSubmit.includes("Edit your answers") && afterSubmit.includes("Update account access"), "the thank-you page the wizard shows after a submit offers both links, as a reopened session does");
      const wizardSrc = (await import("node:fs")).readFileSync(new URL("../../components/onboarding/Wizard.tsx", import.meta.url), "utf8");
      assert(wizardSrc.includes("editMode ? 'Submit changes' : 'Submit'") && wizardSrc.includes("/api/public/onboarding/resubmit"), "the last step's button reads 'Submit changes' and calls resubmit");
    }

    section("10. the access page saves each change as it is made, and a view change reloads the session.");
    {
      const fs = await import("node:fs");
      const view = fs.readFileSync(new URL("../../components/onboarding/PostSubmitAccessView.tsx", import.meta.url), "utf8");
      const change = view.slice(view.indexOf("const handleChange"), view.indexOf("return (", view.indexOf("const handleChange")));
      assert(/void handleSave\(\)/.test(change), "changing a status calls the save");
      assert(view.includes("answers: latest.current") && view.includes("queue.current.then(save)"), "saves are sent in order with the newest values");
      const shell = fs.readFileSync(new URL("../../components/onboarding/OnboardingShell.tsx", import.meta.url), "utf8");
      assert(/lastView\.current === view\) return;[\s\S]{0,80}void fetchSession\(\)/.test(shell), "a change of ?view reloads the session payload");
    }

    section("11. a resubmission keeps a staff edit the client did not also change, and logs a field both changed.");
    {
      const saveDraft = (step: string, answers: Row) =>
        saveStep(post("/api/public/onboarding/save-step", { token: TOKEN, stepKey: step, stepIndex: 2, answers, completed: true }));
      const staffEdit = (step: string, field: string, value: unknown) => {
        const row = db.onboarding_answers.find((a) => a.step_key === step)!;
        row.answers = { ...(row.answers as Row), [field]: value };
      };
      const conflictRows = () => db.admin_activity_log.filter((r) => r.action === "onboarding.resubmit_field_conflict");
      const original = { business_name: "Old Co", business_phone: "555-0101", physical_address: "1 Main St" };

      installStub();
      seed();
      await saveDraft("business_overview", { ...original, business_name: "Client Co" });
      const stored = draftOf("business_overview")?.answers as Row;
      assert(JSON.stringify(stored.__base) === JSON.stringify(original), "the first draft save records the stored answers it started from");
      await saveDraft("business_overview", { ...original, business_name: "Client Co 2" });
      assert(JSON.stringify((draftOf("business_overview")?.answers as Row).__base) === JSON.stringify(original), "a later save of the same draft keeps that starting point");
      const { getSessionDrafts } = await import("../supabase/server");
      const read = (await getSessionDrafts(SESSION_ID))[0];
      assert(!("__base" in read.answers) && JSON.stringify(read.base) === JSON.stringify(original), "reading drafts separates the answers from the starting point");

      installStub();
      seed();
      await saveDraft("business_overview", { ...original, business_name: "Client Co" });
      staffEdit("business_overview", "business_phone", "555-STAFF");
      staffEdit("business_overview", "physical_address", "9 Staff Ave");
      db.onboarding_versions.push({
        session_id: SESSION_ID,
        client_id: CLIENT_ID,
        workbook_id: TEST_WORKBOOK,
        version: 2,
        kind: "staff_edit",
        actor_type: "staff",
        actor: "staff",
        changed_fields: [],
        snapshot: Object.fromEntries(db.onboarding_answers.map((a) => [a.step_key as string, a.answers])),
        note: null,
        is_test: true,
      });
      const res = await resubmit(post("/api/public/onboarding/resubmit", { token: TOKEN }));
      const body = (await res.json()) as { version?: number; changedFields?: string[] };
      const merged = answerOf("business_overview");
      assert(res.status === 200 && merged.business_name === "Client Co", "the field the client changed takes the client's value");
      assert(merged.business_phone === "555-STAFF" && merged.physical_address === "9 Staff Ave", "staff edits made after the draft started, on fields the client left alone, survive");
      assert(JSON.stringify(body.changedFields) === JSON.stringify(["business_overview.business_name"]), "the response lists only the field the client changed");
      const v3 = db.onboarding_versions.find((v) => v.version === 3);
      assert(JSON.stringify(((v3?.changed_fields ?? []) as { path: string }[]).map((c) => c.path)) === JSON.stringify(["business_overview.business_name"]), "the resubmission version lists only what that submission changed");
      assert(conflictRows().length === 0, "no conflict row when the two changes do not overlap");

      installStub();
      seed();
      await saveDraft("business_overview", { ...original, business_name: "Client Co" });
      staffEdit("business_overview", "business_name", "Staff Co");
      staffEdit("business_overview", "business_phone", "555-STAFF");
      await resubmit(post("/api/public/onboarding/resubmit", { token: TOKEN }));
      assert(answerOf("business_overview").business_name === "Client Co" && answerOf("business_overview").business_phone === "555-STAFF", "a field both changed takes the client's value; the other staff edit survives");
      assert(conflictRows().length === 1, "exactly one conflict row per resubmission");
      const row = conflictRows()[0];
      const detail = row.detail as { test: boolean; version: number; fields: { path: string; base: unknown; staff: unknown; client: unknown }[] };
      assert(row.target_type === "client" && row.result === "ok" && row.actor_email === null && row.target_workbook_id === TEST_WORKBOOK, "written like the identity-change row: client target, no actor");
      assert(detail.test === true && detail.version === 2 && detail.fields.length === 1, "test:true for a test client, with the version and one field");
      const f = detail.fields[0];
      assert(f.path === "business_overview.business_name" && f.base === "Old Co" && f.staff === "Staff Co" && f.client === "Client Co", "the field lists the base, staff and client values");

      installStub();
      seed({ workbookId: "AbC123xyz" });
      await saveDraft("goals_strategy", { success_definition: "Client goal" });
      staffEdit("goals_strategy", "success_definition", "Staff goal");
      await resubmit(post("/api/public/onboarding/resubmit", { token: TOKEN }));
      assert((conflictRows()[0]?.detail as { test: boolean }).test === false, "test:false for a real client");

      installStub();
      seed();
      await saveDraft("goals_strategy", { success_definition: "Same as staff" });
      staffEdit("goals_strategy", "success_definition", "Same as staff");
      await resubmit(post("/api/public/onboarding/resubmit", { token: TOKEN }));
      assert(conflictRows().length === 0, "both sides ending on the same value is not a conflict");

      installStub();
      seed();
      db.onboarding_answer_drafts.push({ session_id: SESSION_ID, step_key: "business_overview", answers: { ...original, business_name: "Legacy Co" } });
      staffEdit("business_overview", "business_phone", "555-STAFF");
      await resubmit(post("/api/public/onboarding/resubmit", { token: TOKEN }));
      assert(answerOf("business_overview").business_name === "Legacy Co" && conflictRows().length === 0, "a draft saved before the starting point was recorded still applies its changed fields");

      installStub();
      seed();
      await saveDraft("goals_strategy", { success_definition: "Client goal" });
      staffEdit("goals_strategy", "success_definition", "Staff goal");
      failWrites.add("admin_activity_log");
      const failed = await quiet(() => resubmit(post("/api/public/onboarding/resubmit", { token: TOKEN })));
      assert(failed.status === 503 && db.onboarding_answer_drafts.length > 0, "a conflict alert that cannot be written answers 503 and keeps the drafts");
      failWrites.delete("admin_activity_log");
      const recovered = await resubmit(post("/api/public/onboarding/resubmit", { token: TOKEN }));
      assert(recovered.status === 200 && conflictRows().length === 1, "the retry succeeds and writes the conflict row");

      installStub();
      seed();
      staffEdit("goals_strategy", "success_definition", "Staff goal");
      db.onboarding_versions.push({
        session_id: SESSION_ID,
        client_id: CLIENT_ID,
        workbook_id: TEST_WORKBOOK,
        version: 2,
        kind: "staff_edit",
        actor_type: "staff",
        actor: "staff",
        changed_fields: [],
        snapshot: Object.fromEntries(db.onboarding_answers.map((a) => [a.step_key as string, a.answers])),
        note: null,
        is_test: true,
      });
      await saveDraft("goals_strategy", { success_definition: "Client goal" });
      assert((draftOf("goals_strategy")?.answers as Row).__base !== undefined && ((draftOf("goals_strategy")?.answers as Row).__base as Row).success_definition === "Staff goal", "the draft started after the staff edit records the staff value as its base");
      await resubmit(post("/api/public/onboarding/resubmit", { token: TOKEN }));
      assert(answerOf("goals_strategy").success_definition === "Client goal", "a staff edit made before the draft started is overwritten by the client's change to that field");
      assert(conflictRows().length === 1, "and it is logged as one conflict row");
      const late = conflictRows()[0].detail as { test: boolean; version: number; fields: { path: string; base: unknown; staff: unknown; client: unknown }[] };
      const lf = late.fields[0];
      assert(late.test === true && late.version === 3 && late.fields.length === 1 && lf.path === "goals_strategy.success_definition" && lf.base === "More calls" && lf.staff === "Staff goal" && lf.client === "Client goal", "the row holds the last-submission value as base, with the staff and client values");
    }

    console.log = origLog;
  } finally {
    globalThis.fetch = realFetch;
    console.log = origLog;
  }
  console.log(`\n${checks} checks`);
  console.log(`[[SUITE-END]] sections=${sectionsRun}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
