import { NextResponse, type NextRequest } from "next/server";
import { requireBearerToken } from "@/lib/onboarding/require-bearer-token";
import { createServiceRoleClient } from "@/lib/supabase/server";
import {
  createSiteIntelligenceRecord,
  getSiteIntelligence,
  runSiteAnalysis,
} from "@/lib/siteIntelligence/analyze";
import { runScanCanary } from "@/lib/siteIntelligence/scan-canary";

export const maxDuration = 120;
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const auth = requireBearerToken(request);
  if (!auth.ok) return NextResponse.json({ error: auth.reason }, { status: auth.status });

  const verdict = await runScanCanary({
    create: createSiteIntelligenceRecord,
    run: (id) => runSiteAnalysis(id),
    get: (id) => getSiteIntelligence(id),
    remove: async (id) => {
      const { error } = await createServiceRoleClient()
        .from("onboarding_site_intelligence")
        .delete()
        .eq("id", id);
      if (error) throw new Error(error.message);
    },
  });
  return NextResponse.json(verdict);
}
