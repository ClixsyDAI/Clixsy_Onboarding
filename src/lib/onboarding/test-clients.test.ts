// Run: npx tsx src/lib/onboarding/test-clients.test.ts (also collected by `npm test`)
//
// Test sessions are identified by a "test-" workbook id and must never reach
// the Workbook, the roster sheet or pm_tracker_pushes. Hermetic: global fetch
// is stubbed, so no Supabase and no network, and every request is recorded.

const SECTIONS_EXPECTED = 6;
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

const BEARER = "test-bearer-token-not-a-real-credential";
const SESSION_ID = "3f6b1a2c-0000-4000-8000-000000000001";
const CLIENT_ID = "a1c4e9d2-0000-4000-8000-000000000002";
const SI_ID = "5e5e5e5e-0000-4000-8000-000000000003";
const REPLACED_SI_ID = "5e5e5e5e-0000-4000-8000-000000000004";

type Call = { method: string; url: string; body: string };
let calls: Call[] = [];
let tables: Record<string, unknown[]> = {};
let failReadTable = "";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function installStub() {
  calls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : String((input as Request).url);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, url, body: typeof init?.body === "string" ? init.body : "" });
    const table = /\/rest\/v1\/([a-z_]+)/.exec(url)?.[1] ?? "";
    if (method === "POST") return json([], 201);
    if (method === "GET" && table === failReadTable) return json({ message: "stubbed read failure", code: "XX000" }, 500);
    const sharedWithRealClient = decodeURIComponent(url).includes("client_id=not.in");
    const rows = sharedWithRealClient ? [] : (tables[table] ?? []);
    const wantsObject = new Headers(init?.headers).get("accept")?.includes("pgrst.object");
    if (method === "GET" && wantsObject) return rows.length ? json(rows[0]) : json({ message: "none" }, 406);
    return json(rows);
  }) as typeof fetch;
}

function tablesTouched(...methods: string[]) {
  return calls
    .filter((c) => methods.includes(c.method))
    .map((c) => /\/rest\/v1\/([a-z_]+)/.exec(c.url)?.[1] ?? c.url);
}

function authed(method: string, body?: unknown, bearer: string | null = BEARER) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (bearer !== null) headers.Authorization = `Bearer ${bearer}`;
  return new Request("http://localhost/api/admin/test-sessions", {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  }) as unknown as Parameters<typeof import("../../app/api/admin/test-sessions/route").DELETE>[0];
}

async function main() {
  console.log(`[[SUITE-CONTRACT]] sections=${SECTIONS_EXPECTED}`);
  process.env.SHARED_INTEGRATION_BEARER_TOKEN = BEARER;
  process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:9/";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "stub-role-key";
  process.env.GOOGLE_SHEETS_CLIENT_EMAIL = "sheet-bot@example.invalid";
  process.env.GOOGLE_SHEETS_PRIVATE_KEY = "not-a-real-key";
  process.env.EXPORT_SHEET_ID = "stub-sheet-id";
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
    const { TEST_WORKBOOK_ID_PREFIX, TEST_NUMBER_FLOOR, isTestWorkbookId } = await import("./test-clients");

    section("1. isTestWorkbookId matches only the lowercase 'test-' prefix.");
    assert(TEST_WORKBOOK_ID_PREFIX === "test-" && TEST_NUMBER_FLOOR === 900000, "constants");
    assert(isTestWorkbookId("test-0123456789abcdef"), "test-<hex> is a test id");
    assert(!isTestWorkbookId("Test-0123"), "capitalised prefix is not a test id");
    assert(!isTestWorkbookId("test0123"), "no hyphen is not a test id");
    assert(!isTestWorkbookId(" test-1"), "leading space is not a test id");
    assert(!isTestWorkbookId("AbC123xyz"), "a GHL-shaped id is not a test id");
    assert(!isTestWorkbookId("1234567890"), "a Basecamp-shaped id is not a test id");
    assert(!isTestWorkbookId(null) && !isTestWorkbookId(undefined) && !isTestWorkbookId(42), "non-strings are not test ids");

    const session = { id: SESSION_ID, client_id: CLIENT_ID, status: "submitted" } as unknown as import("@/lib/supabase/server").OnboardingSession;

    section("2. fireDashboardClientBridge skips a test client before calling the Workbook.");
    {
      installStub();
      tables = { clients: [{ client_name: "TEST onboarding", workbook_id: "test-0123456789abcdef", website_url: null }] };
      const { fireDashboardClientBridge } = await import("./dashboard-bridge");
      await quiet(() => fireDashboardClientBridge(session));
      assert(!calls.some((c) => c.url.includes("/api/clients")), "no request to the Workbook /api/clients");
      const audits = calls.filter((c) => c.method === "POST" && c.url.includes("onboarding_audit_events"));
      assert(audits.length === 1 && audits[0].body.includes("dashboard_sync_skipped_test"), "records dashboard_sync_skipped_test");
      assert(!audits[0].body.includes("dashboard_sync_failed"), "and not a failure");
    }
    {
      installStub();
      tables = { clients: [{ client_name: "Real Co", workbook_id: "AbC123xyz", website_url: null }] };
      const { fireDashboardClientBridge } = await import("./dashboard-bridge");
      await quiet(() => fireDashboardClientBridge(session));
      assert(calls.some((c) => c.url.includes("/api/clients")), "control: a real id still reaches the Workbook");
    }

    section("3. exportSubmissionToSheet skips a test client before pm_tracker_pushes or Google.");
    {
      installStub();
      tables = { clients: [{ client_name: "TEST onboarding", workbook_id: "test-0123456789abcdef", website_url: null }] };
      const { exportSubmissionToSheet } = await import("./sheet-export");
      await quiet(() => exportSubmissionToSheet(session));
      assert(!calls.some((c) => c.url.includes("pm_tracker_pushes")), "no pm_tracker_pushes request");
      assert(!calls.some((c) => c.url.includes("googleapis.com")), "no Google request");
      const audits = calls.filter((c) => c.method === "POST" && c.url.includes("onboarding_audit_events"));
      assert(audits.length === 1 && audits[0].body.includes("sheet_export_skipped_test"), "records sheet_export_skipped_test");
      assert(calls.every((c) => c.method === "GET" || c.url.includes("onboarding_audit_events")), "only reads plus the one audit write");
    }
    {
      installStub();
      failReadTable = "clients";
      tables = { clients: [{ client_name: "TEST onboarding", workbook_id: "test-0123456789abcdef", website_url: null }] };
      const { exportSubmissionToSheet } = await import("./sheet-export");
      await quiet(() => exportSubmissionToSheet(session));
      failReadTable = "";
      assert(!calls.some((c) => c.url.includes("pm_tracker_pushes")), "client lookup error: no pm_tracker_pushes request");
      assert(!calls.some((c) => c.url.includes("googleapis.com")), "client lookup error: no Google request");
      const audits = calls.filter((c) => c.method === "POST" && c.url.includes("onboarding_audit_events"));
      assert(audits.length === 1 && audits[0].body.includes("sheet_export_failed") && audits[0].body.includes("client_lookup"), "client lookup error: records sheet_export_failed at client_lookup");
    }

    section("4. refire-bridge refuses a test session with 409 test_session.");
    {
      installStub();
      tables = {
        onboarding_sessions: [{ id: SESSION_ID, client_id: CLIENT_ID, status: "submitted" }],
        clients: [{ workbook_id: "test-0123456789abcdef" }],
      };
      const { POST } = await import("../../app/api/admin/onboarding/sessions/[id]/refire-bridge/route");
      const res = await quiet(() =>
        POST(
          new Request("http://localhost/x", { method: "POST", headers: { Authorization: `Bearer ${BEARER}` } }) as unknown as Parameters<typeof POST>[0],
          { params: Promise.resolve({ id: SESSION_ID }) },
        ),
      );
      const body = (await res.json()) as { error?: string };
      assert(res.status === 409 && body.error === "test_session", "409 test_session");
      assert(!calls.some((c) => c.url.includes("/api/clients") || c.url.includes("googleapis.com")), "no Workbook or Google call");
      assert(tablesTouched("POST", "PATCH", "DELETE").length === 0, "no writes at all");
    }

    section("5. test-sessions DELETE refuses non-test ids and unauthenticated callers.");
    {
      const { DELETE, GET } = await import("../../app/api/admin/test-sessions/route");
      for (const id of ["AbC123xyz", "1234567890", "Test-0123", "xtest-1", "%"]) {
        installStub();
        const res = await DELETE(authed("DELETE", { workbookId: id }));
        const body = (await res.json()) as { error?: string };
        assert(res.status === 400 && body.error === "not_a_test_workbook_id", `refuses ${id}`);
        assert(calls.length === 0, `and touches nothing for ${id}`);
      }
      installStub();
      assert((await DELETE(authed("DELETE", {}, null))).status === 401, "DELETE without bearer -> 401");
      assert((await GET(authed("GET", undefined, "wrong"))).status === 401, "GET with a wrong bearer -> 401");
      assert(calls.length === 0, "unauthenticated calls touch nothing");
      delete process.env.SHARED_INTEGRATION_BEARER_TOKEN;
      assert((await DELETE(authed("DELETE", {}))).status === 503, "unconfigured bearer fails closed -> 503");
      process.env.SHARED_INTEGRATION_BEARER_TOKEN = BEARER;
    }

    section("6. test-sessions DELETE removes only test rows, children first, clients last.");
    {
      installStub();
      tables = {
        clients: [{ id: CLIENT_ID, workbook_id: "test-0123456789abcdef" }, { id: "real-1", workbook_id: "AbC123xyz" }],
        onboarding_sessions: [{ id: SESSION_ID, site_intelligence_id: SI_ID, created_at: "2026-12-19T00:00:00Z" }],
        onboarding_audit_events: [{ payload: { website_url: "https://example.com" } }],
        onboarding_site_intelligence: [{ id: REPLACED_SI_ID }],
      };
      const { DELETE, GET } = await import("../../app/api/admin/test-sessions/route");
      const res = await DELETE(authed("DELETE"));
      const body = (await res.json()) as { ok?: boolean; clients?: number; counts?: Record<string, number> };
      assert(res.status === 200 && body.ok === true, "200 ok");
      assert(body.clients === 1, "only the test client is counted, the real-looking row is filtered out");
      const order = tablesTouched("DELETE");
      assert(
        order.join(",") ===
          "onboarding_audit_events,onboarding_open_events,onboarding_field_edits,onboarding_reminders,onboarding_answer_drafts,onboarding_answers,client_brief_versions,onboarding_sessions,onboarding_site_intelligence,pm_tracker_pushes,onboarding_versions,clients",
        "delete order: session children (drafts included), brief versions, sessions, site intelligence, pushes, onboarding versions, clients",
      );
      const siDelete = calls.find((c) => c.method === "DELETE" && c.url.includes("onboarding_site_intelligence"));
      const siUrl = siDelete ? decodeURIComponent(siDelete.url) : "";
      assert(siUrl.includes(SI_ID) && siUrl.includes(REPLACED_SI_ID), "scans the session replaced are deleted with the linked one");
      const draftsDelete = calls.find((c) => c.method === "DELETE" && c.url.includes("onboarding_answer_drafts"));
      assert(!!draftsDelete && draftsDelete.url.includes(SESSION_ID), "drafts are deleted by the test sessions' ids");
      const versionsDelete = calls.find((c) => c.method === "DELETE" && c.url.includes("onboarding_versions"));
      const versionsUrl = versionsDelete ? decodeURIComponent(versionsDelete.url) : "";
      assert(versionsUrl.includes("is_test=eq.true") && versionsUrl.includes("workbook_id=like.test-%"), "onboarding_versions delete is limited to is_test rows with a test- workbook id");
      const clientsDelete = calls.find((c) => c.method === "DELETE" && c.url.includes("/rest/v1/clients"));
      assert(!!clientsDelete && clientsDelete.url.includes(CLIENT_ID) && !clientsDelete.url.includes("real-1"), "clients delete targets only the test client id");
      const pmDelete = calls.find((c) => c.method === "DELETE" && c.url.includes("pm_tracker_pushes"));
      assert(!!pmDelete && decodeURIComponent(pmDelete.url).includes("like.test-%"), "pm_tracker_pushes delete is filtered by the test- prefix");
      const lookup = calls.find((c) => c.method === "GET" && c.url.includes("/rest/v1/clients"));
      assert(!!lookup && decodeURIComponent(lookup.url).includes("like.test-%"), "client lookup is filtered by the test- prefix");

      installStub();
      tables = { clients: [{ id: CLIENT_ID, workbook_id: "test-0123456789abcdef" }], onboarding_sessions: [{ id: SESSION_ID, client_id: CLIENT_ID, status: "draft", created_at: "2026-12-19T00:00:00Z" }] };
      const list = await GET(authed("GET"));
      const listText = await list.text();
      assert(list.status === 200 && listText.includes(SESSION_ID) && listText.includes("test-0123456789abcdef"), "GET lists workbookId and sessionId");
      assert(!/pin|token/i.test(listText), "GET never returns a pin or token field");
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
