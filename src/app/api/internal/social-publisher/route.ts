import { NextResponse } from 'next/server'
import { isAuthorizedCron } from '@/lib/cron-auth'
import { supabaseAdmin } from '@/lib/supabase'
import { type ClaimedPost, publishClaimedPost } from '@/lib/social/store'
import { YOUTUBE_UPLOAD_BUDGET_MS } from '@/lib/social/youtube'

// Reels may poll Meta for up to 30 s each; YouTube uses ~200 s budget (shared across the run).
export const maxDuration = 300
export const dynamic = 'force-dynamic'

/** Leave margin under maxDuration=300 for claim/recovery/response. */
const RUN_BUDGET_MS = 280_000

/** A 'publishing' row with no container/publish_id this old was interrupted (e.g. a function timeout). */
const STALE_PUBLISHING_MS = 15 * 60 * 1000

export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  // Recover interrupted publishes. They are marked failed (not re-queued) because the platform may already
  // have received the upload; an admin checks the account and retries from the publisher.
  // YouTube mid-upload keeps youtube_upload_session_uri — do not treat those as stale.
  const { data: stale, error: staleError } = await supabaseAdmin()
    .from('gaveho_social_posts')
    .update({ status: 'failed', error: 'Publishing was interrupted before the platform confirmed it. Check the account, then retry.' })
    .eq('status', 'publishing')
    .is('container_id', null)
    .is('youtube_upload_session_uri', null)
    .lt('last_attempt_at', new Date(Date.now() - STALE_PUBLISHING_MS).toISOString())
    .select('id')
  if (staleError) {
    // Column missing before YouTube migration: fall back to the previous filter.
    const msg = (staleError.message ?? '').toLowerCase()
    if (msg.includes('youtube_upload_session_uri')) {
      const fallback = await supabaseAdmin()
        .from('gaveho_social_posts')
        .update({ status: 'failed', error: 'Publishing was interrupted before the platform confirmed it. Check the account, then retry.' })
        .eq('status', 'publishing')
        .is('container_id', null)
        .lt('last_attempt_at', new Date(Date.now() - STALE_PUBLISHING_MS).toISOString())
        .select('id')
      if (fallback.error) console.error('[social-publisher] stale recovery failed:', fallback.error.message)
    } else {
      console.error('[social-publisher] stale recovery failed:', staleError.message)
    }
  }
  const { data, error } = await supabaseAdmin().rpc('gaveho_claim_due_social_posts', { batch_size: 3 })
  if (error) {
    console.error('[social-publisher] claim failed:', error.message)
    return NextResponse.json({ error: 'Could not claim scheduled posts.' }, { status: 500 })
  }
  const runDeadline = Date.now() + RUN_BUDGET_MS
  const results = []
  for (const post of (data ?? []) as ClaimedPost[]) {
    const remaining = runDeadline - Date.now()
    if (remaining < 10_000) {
      // Already claimed; next cron resumes publishing rows. Avoid blowing maxDuration.
      console.warn('[social-publisher] run budget exhausted; deferring remaining claimed posts', {
        postId: post.id,
        remainingMs: remaining,
      })
      break
    }
    const youtubeBudgetMs = Math.min(YOUTUBE_UPLOAD_BUDGET_MS, Math.max(remaining - 5_000, 10_000))
    results.push(
      await publishClaimedPost(post, {
        reelWaitMs: Math.min(30_000, remaining),
        youtubeBudgetMs,
      }),
    )
  }
  return NextResponse.json({ recovered: stale?.length ?? 0, claimed: results.length, results: results.map(({ id, status }) => ({ id, status })) })
}
