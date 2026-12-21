import { createServiceRoleClient } from "@/lib/supabase/server";
import { TEST_WORKBOOK_ID_PREFIX, isTestWorkbookId } from "./test-clients";

type Db = ReturnType<typeof createServiceRoleClient>;

export type PurgeCounts = Record<string, number>;

export type PurgeResult =
  | { ok: true; clients: number; counts: PurgeCounts }
  | { ok: false; status: 400 | 500; error: string };

const LIKE_PATTERN = `${TEST_WORKBOOK_ID_PREFIX}%`;

type TestClient = { id: string; workbook_id: string };

async function findTestClients(
  db: Db,
  workbookId?: string,
): Promise<{ rows: TestClient[] } | { error: string }> {
  let q = db.from("clients").select("id, workbook_id");
  q = workbookId === undefined ? q.like("workbook_id", LIKE_PATTERN) : q.eq("workbook_id", workbookId);
  const { data, error } = await q;
  if (error) return { error: `clients lookup: ${error.message}` };
  const rows = ((data ?? []) as TestClient[]).filter((r) => isTestWorkbookId(r.workbook_id));
  return { rows };
}

export type TestSessionRow = {
  workbookId: string;
  sessionId: string;
  status: string;
  createdAt: string;
};

export async function listTestSessions(
  db: Db,
): Promise<{ ok: true; sessions: TestSessionRow[] } | { ok: false; error: string }> {
  const found = await findTestClients(db);
  if ("error" in found) return { ok: false, error: found.error };
  if (found.rows.length === 0) return { ok: true, sessions: [] };
  const byClient = new Map(found.rows.map((c) => [c.id, c.workbook_id]));
  const { data, error } = await db
    .from("onboarding_sessions")
    .select("id, client_id, status, created_at")
    .in("client_id", [...byClient.keys()])
    .order("created_at", { ascending: false });
  if (error) return { ok: false, error: `sessions lookup: ${error.message}` };
  const sessions = (
    (data ?? []) as { id: string; client_id: string; status: string; created_at: string }[]
  ).map((s) => ({
    workbookId: byClient.get(s.client_id) ?? "",
    sessionId: s.id,
    status: s.status,
    createdAt: s.created_at,
  }));
  return { ok: true, sessions };
}

export async function purgeTestClients(db: Db, workbookId?: string): Promise<PurgeResult> {
  if (workbookId !== undefined && !isTestWorkbookId(workbookId)) {
    return { ok: false, status: 400, error: "not_a_test_workbook_id" };
  }

  const found = await findTestClients(db, workbookId);
  if ("error" in found) return { ok: false, status: 500, error: found.error };
  const clientIds = found.rows.map((c) => c.id);
  const counts: PurgeCounts = {};

  const del = async (table: string, column: string, values: string[]): Promise<string | null> => {
    if (values.length === 0) {
      counts[table] = 0;
      return null;
    }
    const { data, error } = await db.from(table).delete().in(column, values).select();
    if (error) return `${table}: ${error.message}`;
    counts[table] = (data ?? []).length;
    return null;
  };

  let sessionIds: string[] = [];
  let siteIntelligenceIds: string[] = [];
  if (clientIds.length > 0) {
    const { data, error } = await db
      .from("onboarding_sessions")
      .select("id, site_intelligence_id, created_at")
      .in("client_id", clientIds);
    if (error) return { ok: false, status: 500, error: `sessions lookup: ${error.message}` };
    const rows = (data ?? []) as { id: string; site_intelligence_id: string | null; created_at: string }[];
    sessionIds = rows.map((r) => r.id);
    // A session's link moves to its newest scan, so earlier scans of the same session are no longer
    // linked. Their URLs are in the rate-limit audit rows, and a scan nothing links is safe to remove.
    const { data: scanEvents, error: scanEventsError } = await db
      .from("onboarding_audit_events")
      .select("payload")
      .in("session_id", sessionIds)
      .eq("event_type", "site_intelligence_analyze_requested");
    if (scanEventsError) {
      return { ok: false, status: 500, error: `scan requests lookup: ${scanEventsError.message}` };
    }
    const scannedUrls = [
      ...new Set(
        ((scanEvents ?? []) as { payload: { website_url?: unknown } | null }[])
          .map((e) => e.payload?.website_url)
          .filter((v): v is string => typeof v === "string"),
      ),
    ];
    let replaced: string[] = [];
    if (scannedUrls.length > 0) {
      const since = rows.map((r) => r.created_at).sort()[0];
      const { data: scans, error: scansError } = await db
        .from("onboarding_site_intelligence")
        .select("id")
        .in("website_url", scannedUrls)
        .gte("created_at", since);
      if (scansError) return { ok: false, status: 500, error: `scans lookup: ${scansError.message}` };
      replaced = ((scans ?? []) as { id: string }[]).map((r) => r.id);
    }
    const candidates = [
      ...new Set([...rows.map((r) => r.site_intelligence_id).filter((v): v is string => !!v), ...replaced]),
    ];
    if (candidates.length > 0) {
      const { data: shared, error: sharedError } = await db
        .from("onboarding_sessions")
        .select("site_intelligence_id")
        .in("site_intelligence_id", candidates)
        .not("client_id", "in", `(${clientIds.join(",")})`);
      if (sharedError) {
        return { ok: false, status: 500, error: `site intelligence sharing lookup: ${sharedError.message}` };
      }
      const keep = new Set(
        ((shared ?? []) as { site_intelligence_id: string }[]).map((r) => r.site_intelligence_id),
      );
      siteIntelligenceIds = candidates.filter((id) => !keep.has(id));
    }
  }

  const steps: [string, string, string[]][] = [
    ["onboarding_audit_events", "session_id", sessionIds],
    ["onboarding_open_events", "session_id", sessionIds],
    ["onboarding_field_edits", "session_id", sessionIds],
    ["onboarding_reminders", "session_id", sessionIds],
    ["onboarding_answer_drafts", "session_id", sessionIds],
    ["onboarding_answers", "session_id", sessionIds],
    ["client_brief_versions", "client_id", clientIds],
    ["onboarding_sessions", "id", sessionIds],
    ["onboarding_site_intelligence", "id", siteIntelligenceIds],
  ];
  for (const [table, column, values] of steps) {
    const failure = await del(table, column, values);
    if (failure) return { ok: false, status: 500, error: failure };
  }

  let pm = db.from("pm_tracker_pushes").delete();
  pm = workbookId === undefined ? pm.like("workbook_id", LIKE_PATTERN) : pm.eq("workbook_id", workbookId);
  const { data: pmRows, error: pmError } = await pm.select();
  if (pmError) return { ok: false, status: 500, error: `pm_tracker_pushes: ${pmError.message}` };
  counts.pm_tracker_pushes = (pmRows ?? []).length;

  // Version history is append-only; only rows flagged is_test can be deleted.
  let versions = db.from("onboarding_versions").delete().eq("is_test", true);
  versions =
    workbookId === undefined ? versions.like("workbook_id", LIKE_PATTERN) : versions.eq("workbook_id", workbookId);
  const { data: versionRows, error: versionError } = await versions.select();
  if (versionError) return { ok: false, status: 500, error: `onboarding_versions: ${versionError.message}` };
  counts.onboarding_versions = (versionRows ?? []).length;

  const failure = await del("clients", "id", clientIds);
  if (failure) return { ok: false, status: 500, error: failure };

  return { ok: true, clients: clientIds.length, counts };
}
