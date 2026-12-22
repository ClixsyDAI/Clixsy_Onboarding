import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { requireBearerToken } from "@/lib/onboarding/require-bearer-token";
import { listTestSessions, purgeTestClients } from "@/lib/onboarding/test-session-purge";
import { databaseUnavailable } from "@/lib/supabase/db-failure";

const DeleteBody = z.object({ workbookId: z.string().min(1).optional() });

export async function GET(request: NextRequest) {
  const auth = requireBearerToken(request);
  if (!auth.ok) return NextResponse.json({ error: auth.reason }, { status: auth.status });

  const result = await listTestSessions(createServiceRoleClient());
  if (!result.ok) {
    console.error("[test-sessions] list failed:", result.error);
    return databaseUnavailable();
  }
  return NextResponse.json({ ok: true, sessions: result.sessions });
}

export async function DELETE(request: NextRequest) {
  const auth = requireBearerToken(request);
  if (!auth.ok) return NextResponse.json({ error: auth.reason }, { status: auth.status });

  let raw: unknown = {};
  const text = await request.text();
  if (text.trim() !== "") {
    try {
      raw = JSON.parse(text);
    } catch {
      return NextResponse.json({ error: "invalid_json" }, { status: 400 });
    }
  }
  const parsed = DeleteBody.safeParse(raw);
  if (!parsed.success) return NextResponse.json({ error: "invalid_body" }, { status: 400 });

  const result = await purgeTestClients(createServiceRoleClient(), parsed.data.workbookId);
  if (!result.ok) {
    if (result.status === 400) return NextResponse.json({ error: result.error }, { status: 400 });
    console.error("[test-sessions] purge failed:", result.error);
    return databaseUnavailable();
  }
  return NextResponse.json({ ok: true, clients: result.clients, counts: result.counts });
}
