import { NextRequest, NextResponse } from 'next/server';
import { linkSiteIntelligenceToSession, SiteIntelligenceNotLinkableError } from '@/lib/siteIntelligence/analyze';
import { databaseUnavailable, isDatabaseFailure } from '@/lib/supabase/db-failure';

export async function POST(request: NextRequest) {
  try {
    const { sessionId, siteIntelligenceId } = await request.json();

    if (!sessionId || !siteIntelligenceId) {
      return NextResponse.json(
        { error: 'sessionId and siteIntelligenceId are required' },
        { status: 400 }
      );
    }

    await linkSiteIntelligenceToSession(sessionId, siteIntelligenceId);

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Error linking site intelligence:', error);
    if (isDatabaseFailure(error)) return databaseUnavailable();
    if (error instanceof SiteIntelligenceNotLinkableError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.reason === 'not_found' ? 404 : 409 }
      );
    }
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal server error' },
      { status: 500 }
    );
  }
}
