import { NextResponse } from 'next/server'
import { isAuthorizedCron } from '@/lib/cron-auth'
import { supabaseAdmin } from '@/lib/supabase'
import { type ClaimedPost, publishClaimedPost } from '@/lib/social/store'
import {
  deferredClaimResetPatch,
  PUBLISHER_MAX_DURATION_MS,
  PUBLISHER_STORY_RESPONSE_MARGIN_MS,
  RUN_BUDGET_MS,
  shouldDeferClaimedPost,
  storyCaptureDurationMs,
  youtubeBudgetForRemaining,
} from '@/lib/social/publisher-run'
import { syncActiveStoryInsights, type StoryInsightsSyncSummary } from '@/lib/social/insights-sync'

// Reels may poll Meta for up to 30 s each; YouTube uses ~200 s budget (shared across the run).
export const maxDuration = 300
export const dynamic = 'force-dynamic'

/** A 'publishing' row with no container/publish_id this old was interrupted (e.g. a function timeout). */
const STALE_PUBLISHING_MS = 15 * 60 * 1000

/**
 * Reset freshly claimed rows (publishing, no container, no YouTube session) back to scheduled
 * and undo the claim RPC's publish_attempts increment. Mid-upload rows with a session/container
 * are left publishing for the next cron.
 */
async function deferClaimedPosts(posts: ClaimedPost[]) {
  for (const post of posts) {
    const { error } = await supabaseAdmin()
      .from('gaveho_social_posts')
      .update(deferredClaimResetPatch(post.publish_attempts))
      .eq('id', post.id)
      .eq('status', 'publishing')
      .is('container_id', null)
      .is('youtube_upload_session_uri', null)
    if (error) {
      console.error('[social-publisher] defer reset failed:', { postId: post.id, message: error.message })
    }
  }
}

export async function GET(request: Request) {
  const invocationStart = Date.now()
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
  const claimed = (data ?? []) as ClaimedPost[]
  const runDeadline = Date.now() + RUN_BUDGET_MS
  const results = []
  for (let i = 0; i < claimed.length; i++) {
    const post = claimed[i]!
    const remaining = runDeadline - Date.now()
    if (shouldDeferClaimedPost(post.platform, remaining)) {
      // Already claimed; reset fresh rows to scheduled so stale recovery does not fail them.
      console.warn('[social-publisher] run budget exhausted; deferring remaining claimed posts', {
        postId: post.id,
        platform: post.platform,
        remainingMs: remaining,
      })
      await deferClaimedPosts(claimed.slice(i))
      break
    }
    const youtubeBudgetMs = youtubeBudgetForRemaining(remaining)
    results.push(
      await publishClaimedPost(post, {
        reelWaitMs: Math.min(30_000, remaining),
        youtubeBudgetMs,
      }),
    )
  }

  let storyInsights: StoryInsightsSyncSummary | { skipped: true; reason: 'time_budget' } | { error: true } | undefined
  const storyCaptureDeadline =
    invocationStart + PUBLISHER_MAX_DURATION_MS - PUBLISHER_STORY_RESPONSE_MARGIN_MS
  const remainingFromInvocationMs = storyCaptureDeadline - Date.now()
  const storyBudgetMs = storyCaptureDurationMs(remainingFromInvocationMs)
  if (storyBudgetMs != null) {
    try {
      storyInsights = await syncActiveStoryInsights({
        maxDurationMs: storyBudgetMs,
        now: new Date(),
      })
    } catch (err) {
      console.error(
        '[social-publisher] story insights capture failed:',
        err instanceof Error ? err.message : err,
      )
      storyInsights = { error: true }
    }
  } else {
    storyInsights = { skipped: true, reason: 'time_budget' }
  }

  return NextResponse.json({
    recovered: stale?.length ?? 0,
    claimed: results.length,
    results: results.map(({ id, status }) => ({ id, status })),
    storyInsights,
  })
}
