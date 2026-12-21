// Run: npx tsx src/lib/onboarding/answer-sources.test.ts (also collected by `npm test`)
//
// D14.13. The save-step route records where each saved answer came from (typed,
// or a pre-fill the client accepted), chooses client_ or staff_ from its own
// access check, and never changes the answers JSON. Hermetic: global fetch is
// an in-memory PostgREST stand-in.

export {};

const SECTIONS_EXPECTED = 5;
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
process.env.SUPABASE_SERVICE_ROLE_KEY = "stub-service-role-key-for-the-answer-sources-test";

type Row = Record<string, unknown>;

let db: Record<string, Row[]> = {};

const SESSION_ID = "3f6b1a2c-0000-4000-8000-000000000001";
const CLIENT_ID = "a1c4e9d2-0000-4000-8000-000000000002";
const TOKEN = "tok-answer-sources";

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
      {
        id: SESSION_ID,
        client_id: CLIENT_ID,
        token: TOKEN,
        status,
        flow_version: "v2",
        current_step: status === "submitted" ? 12 : 1,
        submitted_at: status === "submitted" ? "2026-12-01T00:00:00.000Z" : null,
        last_saved_at: "2026-12-01T00:00:00.000Z",
        vertical: "law_firm",
        pin_hash: null,
        pin_attempts: 0,
        pin_lockout_until: null,
        pin_locked_at: null,
      },
    ],
    onboarding_answers:
      status === "submitted"
        ? [
            { id: "a1", session_id: SESSION_ID, step_key: "primary_contact", completed: true, answers: { website_url: "https://old.example", main_contact_name: "Pat Smith", main_contact_title: "Owner", main_contact_email: "pat@example.com", main_contact_phone: "555-0100" }, answer_sources: {} },
            { id: "a2", session_id: SESSION_ID, step_key: "business_overview", completed: true, answers: { business_name: "Old Co", business_phone: "555-0101", physical_address: "1 Main St" }, answer_sources: { business_name: "client_typed", business_phone: "client_accepted_prefill" } },
            { id: "a3", session_id: SESSION_ID, step_key: "submit", completed: true, answers: { confirm_accuracy: true }, answer_sources: {} },
          ]
        : [],
    onboarding_answer_drafts: [],
    onboarding_versions: [],
    onboarding_audit_events: [],
    admin_activity_log: [],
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
const sourcesOf = (step: string) => (rowOf(step)?.answer_sources ?? {}) as Row;

async function main() {
  console.log(`[[SUITE-CONTRACT]] sections=${SECTIONS_EXPECTED}`);
  const realFetch = globalThis.fetch;
  try {
    const saveStep = (await import("../../app/api/public/onboarding/save-step/route")).POST;
    const resubmit = (await import("../../app/api/public/onboarding/resubmit/route")).POST;
    const { signAmBypass } = await import("./am-bypass");
    const { sourcesForSave, sourcesForResubmit } = await import("./answer-sources");
    const { buildCrmPayloadFromSession } = await import("../crm/buildOnboardingPayload");

    section("1. sourcesForSave: prefix, unknown values, merge, dropped fields.");
    {
      const answers = { a: "1", b: "2", c: "3" };
      const r = sourcesForSave({ a: "client_typed", c: "client_accepted_prefill", gone: "client_typed" }, { a: "accepted_prefill", b: "typed", c: "bogus", z: "typed" }, answers, false);
      assert(r.a === "client_accepted_prefill" && r.b === "client_typed", "sent values are stored with the client_ prefix and replace the old entry");
      assert(r.c === "client_accepted_prefill", "an unknown value is ignored and the stored entry stays");
      assert(!("z" in r) && !("gone" in r), "fields not in the saved answers get no entry and lose theirs");
      const staff = sourcesForSave({}, { a: "typed", b: "accepted_prefill" }, answers, true);
      assert(staff.a === "staff_typed" && staff.b === "staff_accepted_prefill", "staff saves use the staff_ prefix");
      const forged = sourcesForSave({}, { a: "staff_typed" }, answers, false);
      assert(Object.keys(forged).length === 0, "a request cannot name a staff_ value itself");
      assert(Object.keys(sourcesForSave(undefined, "nonsense", answers, false)).length === 0, "garbage input gives an empty map");
      const resub = sourcesForResubmit({ a: "client_typed", b: "client_typed" }, { a: "client_accepted_prefill", b: "client_typed" }, { a: "X", b: "Y" }, { a: "X", b: "Stored" });
      assert(resub.a === "client_accepted_prefill" && resub.b === "client_typed", "resubmit takes the draft's source only where the merged value is the draft's value");
    }

    section("2. save-step on an open session stores client sources, merged, and leaves the answers JSON as sent.");
    {
      installStub();
      seed("in_progress");
      const answers = { business_name: "Walk Law", business_phone: "555-0101", physical_address: "1 Main St" };
      const res = await saveStep(post("/api/public/onboarding/save-step", { token: TOKEN, stepKey: "business_overview", stepIndex: 1, answers, completed: true, answerSources: { business_name: "typed", business_phone: "accepted_prefill", physical_address: "bogus", ghost: "typed" } }));
      assert(res.status === 200, "200");
      assert(JSON.stringify(rowOf("business_overview")?.answers) === JSON.stringify(answers), "the stored answers JSON is exactly what was sent, with no new keys");
      assert(JSON.stringify(sourcesOf("business_overview")) === JSON.stringify({ business_name: "client_typed", business_phone: "client_accepted_prefill" }), "sources: typed and accepted, the bogus value and the unknown field are dropped");

      const again = await saveStep(post("/api/public/onboarding/save-step", { token: TOKEN, stepKey: "business_overview", stepIndex: 1, answers: { ...answers, physical_address: "2 Elm St" }, completed: true, answerSources: { physical_address: "typed" } }));
      assert(again.status === 200, "a second save with only one field marked");
      assert(JSON.stringify(sourcesOf("business_overview")) === JSON.stringify({ business_name: "client_typed", business_phone: "client_accepted_prefill", physical_address: "client_typed" }), "it merges with the stored map and keeps the earlier entries");

      await saveStep(post("/api/public/onboarding/save-step", { token: TOKEN, stepKey: "business_overview", stepIndex: 1, answers: { business_name: "Walk Law", business_phone: "555-0101" }, completed: false }));
      assert(JSON.stringify(sourcesOf("business_overview")) === JSON.stringify({ business_name: "client_typed", business_phone: "client_accepted_prefill" }), "a field no longer in the answers loses its entry; a save with no sources keeps the rest");

      const none = await saveStep(post("/api/public/onboarding/save-step", { token: TOKEN, stepKey: "goals_strategy", stepIndex: 2, answers: { success_definition: "More calls" }, completed: false }));
      assert(none.status === 200 && JSON.stringify(sourcesOf("goals_strategy")) === "{}", "a save from an older page (no answerSources) stores an empty map");
    }

    section("3. the same save under a valid AM-bypass signature stores staff_ sources.");
    {
      installStub();
      seed("in_progress");
      const body = { token: TOKEN, stepKey: "business_overview", stepIndex: 1, answers: { business_name: "AM Co", business_phone: "555-0101", physical_address: "1 Main St" }, completed: true, answerSources: { business_name: "typed", business_phone: "accepted_prefill" } };
      const ok = await saveStep(post("/api/public/onboarding/save-step", body, { "x-am-bypass": signAmBypass(SESSION_ID) }));
      assert(ok.status === 200 && JSON.stringify(sourcesOf("business_overview")) === JSON.stringify({ business_name: "staff_typed", business_phone: "staff_accepted_prefill" }), "valid signature: staff_typed and staff_accepted_prefill");

      installStub();
      seed("in_progress");
      await saveStep(post("/api/public/onboarding/save-step", body, { "x-am-bypass": "forged-signature" }));
      assert(JSON.stringify(sourcesOf("business_overview")) === JSON.stringify({ business_name: "client_typed", business_phone: "client_accepted_prefill" }), "a forged signature is treated as the client: client_ sources");
    }

    section("4. the answers JSON and the Make payload builder do not change.");
    {
      installStub();
      seed("in_progress");
      const steps: Record<string, Row> = {
        primary_contact: { website_url: "https://x.example", main_contact_name: "Pat Smith", main_contact_title: "Owner", main_contact_email: "pat@example.com", main_contact_phone: "555-0100" },
        business_overview: { business_name: "Walk Law", business_phone: "555-0101", physical_address: "1 Main St" },
      };
      let i = 0;
      for (const [stepKey, answers] of Object.entries(steps)) {
        await saveStep(post("/api/public/onboarding/save-step", { token: TOKEN, stepKey, stepIndex: i++, answers, completed: true, answerSources: Object.fromEntries(Object.keys(answers).map((k) => [k, "accepted_prefill"])) }));
      }
      const stored: Record<string, Row> = {};
      db.onboarding_answers.forEach((r) => {
        stored[r.step_key as string] = r.answers as Row;
      });
      assert(JSON.stringify(stored) === JSON.stringify(steps), "the stored answers equal the input");
      assert(JSON.stringify(buildCrmPayloadFromSession(stored)) === JSON.stringify(buildCrmPayloadFromSession(steps)), "the Make payload builder gives the same output");
      assert(!JSON.stringify(buildCrmPayloadFromSession(stored)).includes("answer_sources") && !JSON.stringify(stored).includes("client_accepted_prefill"), "no source value reaches the answers or the payload");
    }

    section("5. a submitted session: the draft carries sources, and resubmit moves them to the answers.");
    {
      installStub();
      seed("submitted");
      const res = await saveStep(post("/api/public/onboarding/save-step", { token: TOKEN, stepKey: "business_overview", stepIndex: 1, answers: { business_name: "New Co", business_phone: "555-0101", physical_address: "9 Oak Ave" }, completed: true, answerSources: { business_name: "typed", physical_address: "accepted_prefill" } }));
      assert(res.status === 200, "draft save 200");
      const draft = db.onboarding_answer_drafts.find((d) => d.step_key === "business_overview");
      assert(JSON.stringify(draft?.answer_sources) === JSON.stringify({ business_name: "client_typed", business_phone: "client_accepted_prefill", physical_address: "client_accepted_prefill" }), "the draft holds the sources, merged with the stored answers' map");
      assert(JSON.stringify(sourcesOf("business_overview")) === JSON.stringify({ business_name: "client_typed", business_phone: "client_accepted_prefill" }), "the saved answers' sources are untouched until resubmit");

      const re = await resubmit(post("/api/public/onboarding/resubmit", { token: TOKEN }));
      assert(re.status === 200, "resubmit 200");
      assert((rowOf("business_overview")?.answers as Row).business_name === "New Co", "the draft became the answers");
      assert(JSON.stringify(sourcesOf("business_overview")) === JSON.stringify({ business_name: "client_typed", business_phone: "client_accepted_prefill", physical_address: "client_accepted_prefill" }), "and its sources went with it");
      assert(db.onboarding_answer_drafts.length === 0, "the drafts are cleared");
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
