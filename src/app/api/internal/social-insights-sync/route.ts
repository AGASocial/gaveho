import { NextResponse } from 'next/server'
import { isAuthorizedCron } from '@/lib/cron-auth'
import {
  InsightsSyncInProgressError,
  retryInsightsSyncWhileBusy,
  runInsightsSync,
} from '@/lib/social/insights-sync'

// Insights sync: up to ~80 posts/account × a few accounts, concurrency 3.
export const maxDuration = 300
export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const invocationDeadline = Date.now() + 275_000
  try {
    const summary = await retryInsightsSyncWhileBusy(runInsightsSync, {
      deadlineMs: invocationDeadline,
    })
    return NextResponse.json(summary)
  } catch (err) {
    if (err instanceof InsightsSyncInProgressError) {
      return NextResponse.json({ error: 'sincronización en curso' }, { status: 409 })
    }
    console.error('[social-insights-sync] failed:', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'Insights sync failed.' }, { status: 500 })
  }
}
