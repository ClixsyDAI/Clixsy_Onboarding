import { NextResponse, type NextRequest } from "next/server";
import { requireBearerToken } from "@/lib/onboarding/require-bearer-token";
import { createServiceRoleClient } from "@/lib/supabase/server";
import {
  createSiteIntelligenceRecord,
  getSiteIntelligence,
  runSiteAnalysis,
} from "@/lib/siteIntelligence/analyze";
import { runScanCanary } from "@/lib/siteIntelligence/scan-canary";
import { databaseUnavailable, isDatabaseFailure } from "@/lib/supabase/db-failure";

export const maxDuration = 120;
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const auth = requireBearerToken(request);
  if (!auth.ok) return NextResponse.json({ error: auth.reason }, { status: auth.status });

  let verdict: Awaited<ReturnType<typeof runScanCanary>>;
  try {
    verdict = await runScanCanary({
      create: createSiteIntelligenceRecord,
      run: (id) => runSiteAnalysis(id),
      get: (id) => getSiteIntelligence(id, { failOnError: true }),
      remove: async (id) => {
        const { error } = await createServiceRoleClient()
          .from("onboarding_site_intelligence")
          .delete()
          .eq("id", id);
        if (error) throw new Error(error.message);
      },
    });
  } catch (err) {
    console.error("[scan-canary] the canary could not read its record back:", err);
    if (isDatabaseFailure(err)) return databaseUnavailable();
    throw err;
  }
  if (verdict.failure === "create_failed") {
    console.error("[scan-canary] could not create the canary record:", verdict.cause);
    return databaseUnavailable();
  }
  return NextResponse.json(verdict);
}
