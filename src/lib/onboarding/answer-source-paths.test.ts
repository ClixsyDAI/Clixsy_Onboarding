// Run: npx tsx src/lib/onboarding/answer-source-paths.test.ts (also collected by `npm test`)
//
// D14.15. Every server path that writes onboarding_answers or
// onboarding_answer_drafts records an answer source, using only the four
// stored values: the access-update route (client, AM bypass, and the
// edit-after-submit draft it carries values into), the GBP apply action, and
// the admin create route's seed. The answers JSON is never changed by a source.
// Hermetic: global fetch is an in-memory PostgREST stand-in.

export {};

const SECTIONS_EXPECTED = 4;
let sectionsRun = 0;
function section(title: string) {
  sectionsRun++;
  console.log("\n" + title);
}
function assert(cond: boolean, label: string) {
  console.log(`  ${cond ? "PASS" : "FAIL"}  ${label}`);
  if (!cond) process.exitCode = 1;
}

process.env.NEXT_PUBLIC_SUPABASE_URL = "http://stub.supabase.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "stub-service-role-key-for-the-source-paths-test";
process.env.PIN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

type Row = Record<string, unknown>;

let db: Record<string, Row[]> = {};

const SESSION_ID = "3f6b1a2c-0000-4000-8000-000000000011";
const CLIENT_ID = "a1c4e9d2-0000-4000-8000-000000000012";
const TOKEN = "tok-source-paths";
const STORED = ["client_typed", "client_accepted_prefill", "staff_typed", "staff_accepted_prefill"];

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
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
    throw new Error(`stub: unsupported filter ${col}=${expr}`);
  });
}

function installStub() {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url);
    const method = (init?.method ?? "GET").toUpperCase();
    const bodyText = typeof init?.body === "string" ? init.body : "";
    if (url.host !== "stub.supabase.test") return json({ outward: true });

    const name = /\/rest\/v1\/(.+)$/.exec(url.pathname)?.[1] ?? "";
    if (name.startsWith("rpc/")) return json(null);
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

    if (method === "HEAD") return new Response(null, { status: 200, headers: { "content-range": `*/${table.filter((r) => matches(r, filters)).length}` } });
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

function seed(status: "in_progress" | "submitted") {
  db = {
    clients: [{ id: CLIENT_ID, workbook_id: "test-0123456789abcdef", client_name: "TEST onboarding" }],
    onboarding_sessions: [
      { id: SESSION_ID, client_id: CLIENT_ID, token: TOKEN, status, flow_version: "v2", current_step: 12, submitted_at: status === "submitted" ? "2026-12-01T00:00:00.000Z" : null, last_saved_at: "2026-12-01T00:00:00.000Z", vertical: "law_firm", pin_hash: null, pin_attempts: 0, pin_lockout_until: null, pin_locked_at: null },
    ],
    onboarding_answers: [
      { id: "a1", session_id: SESSION_ID, step_key: "access_checklist", completed: true, answers: { ga_access_status: "pending", has_youtube: "no" }, answer_sources: { ga_access_status: "client_accepted_prefill", has_youtube: "client_typed" } },
      { id: "a2", session_id: SESSION_ID, step_key: "seo_targeting", completed: false, answers: { has_gbp: "no", target_cities: "Austin" }, answer_sources: { target_cities: "client_typed" } },
    ],
    onboarding_answer_drafts: [],
    onboarding_versions: [],
    onboarding_audit_events: [],
    admin_activity_log: [],
    agency_accounts: [],
  };
}

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  }) as unknown as import("next/server").NextRequest;
}

const rowOf = (step: string) => db.onboarding_answers.find((a) => a.step_key === step);
const sourcesOf = (step: string) => JSON.stringify(rowOf(step)?.answer_sources ?? {});
const onlyStored = (m: unknown) => Object.values((m ?? {}) as Row).every((v) => STORED.includes(String(v)));

async function main() {
  console.log(`[[SUITE-CONTRACT]] sections=${SECTIONS_EXPECTED}`);
  const realFetch = globalThis.fetch;
  try {
    const updateAccess = (await import("../../app/api/public/onboarding/update-access/route")).POST;
    const create = (await import("../../app/api/admin/onboarding/create/route")).POST;
    const { applyGbpLocationsAction } = await import("../gbp/actions");
    const { signAmBypass } = await import("./am-bypass");

    section("1. update-access by the client: changed fields are client_typed, unchanged fields keep their source.");
    {
      installStub();
      seed("submitted");
      const res = await updateAccess(post("/api/public/onboarding/update-access", { token: TOKEN, answers: { ga_access_status: "granted", has_youtube: "no", wordpress_access_status: "granted", bogus_field: "x" } }));
      assert(res.status === 200, "200");
      assert(JSON.stringify(rowOf("access_checklist")?.answers) === JSON.stringify({ ga_access_status: "granted", has_youtube: "no", wordpress_access_status: "granted" }), "the stored answers are the merge, with no source or extra key in them");
      assert(sourcesOf("access_checklist") === JSON.stringify({ ga_access_status: "client_typed", has_youtube: "client_typed", wordpress_access_status: "client_typed" }), "ga and wordpress changed: client_typed; has_youtube unchanged keeps client_typed from before");
      assert(onlyStored(rowOf("access_checklist")?.answer_sources), "only the four stored values appear");
    }

    section("2. update-access under AM bypass is staff_typed, and the draft it carries values into gets sources too.");
    {
      installStub();
      seed("submitted");
      db.onboarding_answer_drafts.push({ session_id: SESSION_ID, step_key: "access_checklist", answers: { gbp_access_status: "pending", has_youtube: "yes" }, answer_sources: { gbp_access_status: "client_typed" } });
      const res = await updateAccess(post("/api/public/onboarding/update-access", { token: TOKEN, answers: { ga_access_status: "granted" } }, { "x-am-bypass": signAmBypass(SESSION_ID) }));
      assert(res.status === 200, "200");
      assert(sourcesOf("access_checklist") === JSON.stringify({ ga_access_status: "staff_typed", has_youtube: "client_typed" }), "the AM's change is staff_typed; the untouched field keeps client_typed");
      const draft = db.onboarding_answer_drafts[0];
      assert(JSON.stringify(draft.answer_sources) === JSON.stringify({ gbp_access_status: "client_typed", ga_access_status: "staff_typed" }), "the draft keeps its own source and gains the carried field as staff_typed");
      assert(Object.keys(draft.answers as Row).sort().join() === "ga_access_status,gbp_access_status,has_youtube", "the draft's answers are still only answers");
    }

    section("3. the GBP apply action records staff_accepted_prefill for the fields it sets and keeps the rest.");
    {
      installStub();
      seed("in_progress");
      const out = await applyGbpLocationsAction(SESSION_ID, [{ url: "https://maps.google.com/?cid=1" }]);
      assert(out.ok === true, "the action succeeds");
      assert(JSON.stringify(rowOf("seo_targeting")?.answers) === JSON.stringify({ has_gbp: "yes", target_cities: "Austin", gbp_locations: [{ url: "https://maps.google.com/?cid=1" }] }), "the answers are the same shape as before");
      assert(JSON.stringify(Object.entries(rowOf("seo_targeting")?.answer_sources as Row).sort()) === JSON.stringify(Object.entries({ target_cities: "client_typed", has_gbp: "staff_accepted_prefill", gbp_locations: "staff_accepted_prefill" }).sort()), "has_gbp and gbp_locations: staff_accepted_prefill; target_cities keeps client_typed");
      assert(onlyStored(rowOf("seo_targeting")?.answer_sources), "only the four stored values appear");
    }

    section("4. the admin create route seeds primary_contact with staff_typed on every seeded field.");
    {
      installStub();
      seed("in_progress");
      db.onboarding_sessions = [];
      db.onboarding_answers = [];
      db.clients = [];
      const res = await create(post("/api/admin/onboarding/create", { clientName: "TEST seeded", accountManager: "Test AM", vertical: "law_firm", contactName: "Pat Smith", contactEmail: "pat@example.com", contactPhone: "555-0100", websiteUrl: "https://seeded.example", workbookId: "test-seeded0001" }));
      assert(res.status === 200, "200");
      const row = db.onboarding_answers.find((a) => a.step_key === "primary_contact");
      assert(!!row && Object.keys(row.answers as Row).sort().join() === "main_contact_email,main_contact_name,main_contact_phone,website_url", "the seed writes the same four answers as before");
      assert(JSON.stringify(row?.answer_sources) === JSON.stringify({ website_url: "staff_typed", main_contact_name: "staff_typed", main_contact_email: "staff_typed", main_contact_phone: "staff_typed" }), "each seeded field is staff_typed");
    }
  } finally {
    globalThis.fetch = realFetch;
  }
  console.log(`[[SUITE-END]] sections=${sectionsRun}`);
  process.exit(process.exitCode ?? 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
