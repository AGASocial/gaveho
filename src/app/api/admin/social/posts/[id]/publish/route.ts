import { NextResponse } from 'next/server'
import { noStoreHeaders, requireAdminApi } from '@/lib/admin/auth'
import { supabaseAdmin } from '@/lib/supabase'
import { enforceStoryVideoLimits, PostError } from '@/lib/social/posts'
import { type ClaimedPost, publishClaimedPost } from '@/lib/social/store'
import { YOUTUBE_UPLOAD_BUDGET_MS } from '@/lib/social/youtube'
import { YOUTUBE_FRESH_CLAIM_RESET } from '@/lib/social/youtube-store'

// Align with agent + cron YouTube budgets (~200 s); was 60 and could start uploads under reserve.
export const maxDuration = 300

const STALE_PUBLISHING_MS = 15 * 60 * 1000

// Publish now (draft / scheduled / failed retry, or a 'publishing' row stuck for 15+ minutes).
// Atomic claim prevents double publishing.
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const guard = await requireAdminApi()
  if (guard instanceof NextResponse) return guard
  const { id } = await params
  const db = supabaseAdmin()
  const { data: current } = await db
    .from('gaveho_social_posts')
    .select('caption,publish_attempts,status,container_id,last_attempt_at,platform,media_type,media_urls')
    .eq('id', id)
    .maybeSingle()
  if (!current) return NextResponse.json({ error: 'Post not found.' }, { status: 404, headers: noStoreHeaders })
  if (current.media_type !== 'story' && !current.caption?.trim()) {
    return NextResponse.json({ error: 'Add a caption first.' }, { status: 422, headers: noStoreHeaders })
  }
  // Re-check Story limits only when this retry will create a new container.
  if (current.media_type === 'story' && current.media_urls?.[0] && !current.container_id) {
    try {
      await enforceStoryVideoLimits(current.media_urls[0])
    } catch (e) {
      const status = e instanceof PostError ? e.status : 422
      return NextResponse.json({ error: e instanceof Error ? e.message : 'Could not read the story video.' }, { status, headers: noStoreHeaders })
    }
  }
  const staleBefore = new Date(Date.now() - STALE_PUBLISHING_MS).toISOString()
  const stale = current.status === 'publishing' && (!current.last_attempt_at || current.last_attempt_at < staleBefore)
  let claim = db
    .from('gaveho_social_posts')
    .update({
      status: 'publishing',
      error: null,
      last_attempt_at: new Date().toISOString(),
      // A stuck row keeps its container / TikTok publish_id / YouTube session so the retry resumes.
      // Fresh claim from draft/scheduled/failed clears YouTube session and resets publish_attempts
      // so a post is never permanently dead after the attempt ceiling.
      // Instagram Stories/Reels keep container_id: if Meta already published, retry must finalize
      // that container instead of creating a new one.
      ...(stale
        ? { publish_attempts: (current.publish_attempts ?? 0) + 1 }
        : {
            ...(current.platform !== 'tiktok' &&
            current.platform !== 'youtube' &&
            (current.media_type === 'story' || current.media_type === 'reel')
              ? {}
              : { container_id: null, container_created_at: null }),
            ...(current.platform === 'youtube'
              ? YOUTUBE_FRESH_CLAIM_RESET
              : { publish_attempts: (current.publish_attempts ?? 0) + 1 }),
          }),
    })
    .eq('id', id)
  claim = stale
    ? claim.eq('status', 'publishing').or(`last_attempt_at.is.null,last_attempt_at.lt.${staleBefore}`)
    : claim.in('status', ['draft', 'scheduled', 'failed'])
  // '*' so this works whether or not the TikTok migration (tiktok_options) is applied yet.
  const { data: post, error } = await claim.select('*').maybeSingle<ClaimedPost>()
  if (error) return NextResponse.json({ error: 'Could not claim post.' }, { status: 500, headers: noStoreHeaders })
  if (!post) return NextResponse.json({ error: 'Post is already publishing or published.' }, { status: 409, headers: noStoreHeaders })
  const result = await publishClaimedPost(post, {
    youtubeBudgetMs: YOUTUBE_UPLOAD_BUDGET_MS,
  })
  return NextResponse.json(result, { status: result.status === 'published' ? 200 : result.status === 'publishing' ? 202 : 502, headers: noStoreHeaders })
}
