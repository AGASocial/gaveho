import { NextResponse } from 'next/server'
import { noStoreHeaders } from '@/lib/admin/auth'
import { findAccount } from '@/lib/social/accounts'
import { requireAgentApi, scopeAllows } from '@/lib/social/agent-auth'
import { checkAgentMediaPath, conflictingMediaSources, isOwnAgentUploadUrl, mediaPathOf, mediaUrlOf, type MediaPathCheck } from '@/lib/social/agent-uploads'
import { type ImageInput, ingestImage, ingestUploadedImage, ingestUploadedVideo, ingestVideo, removeAgentOriginals, type VideoInput } from '@/lib/social/media'
import { parseOptionalCreateMetadata, truncateMetadataForList } from '@/lib/social/post-metadata'
import { resolveCreateProducerContext, truncateGenerationContextForList } from '@/lib/social/producer-context'
import {
  type AccountOutcome,
  createSocialPosts,
  listSocialPosts,
  lookupAgentKeyNames,
  multiStatus,
  outcomeStatus,
  PostError,
} from '@/lib/social/posts'
import { socialMediaPrefix } from '@/lib/social/store'
import { tiktokAgentFields, type TikTokOptions } from '@/lib/social/tiktok'
import { YOUTUBE_UPLOAD_BUDGET_MS, youtubeAgentFields, type YouTubeOptions } from '@/lib/social/youtube'
import { MAX_MEDIA, parseCreatePost } from '@/lib/social/validation'

// Reel videos (≤ 300 MB) are downloaded and stored before the inline publish attempt.
export const maxDuration = 300
export const dynamic = 'force-dynamic'

const STATUSES = ['draft', 'scheduled', 'publishing', 'published', 'failed']
const err = (status: number, error: string) => NextResponse.json({ error }, { status, headers: noStoreHeaders })

// GET ?status=&account=&limit= — recent posts.
export async function GET(request: Request) {
  const scope = await requireAgentApi(request)
  if (scope instanceof NextResponse) return scope
  const params = new URL(request.url).searchParams
  const status = params.get('status') ?? undefined
  if (status && !STATUSES.includes(status)) return err(422, `status must be one of ${STATUSES.join(', ')}.`)
  let accountId: string | undefined
  const accountRef = params.get('account')
  if (accountRef) {
    const account = await findAccount(accountRef)
    if (!account) return err(404, 'Account not found.')
    if (!scopeAllows(scope, account.id)) return err(403, 'This API key is not allowed to access that account.')
    accountId = account.id
  }
  const limit = Math.min(Math.max(Number(params.get('limit')) || 20, 1), 100)
  try {
    const rows = (await listSocialPosts({ status, accountId, accountIds: scope.accountIds ?? undefined, limit })) ?? []
    const keyNames = await lookupAgentKeyNames(rows.map((row) => (typeof row.agent_key_id === 'string' ? row.agent_key_id : null)))
    // TikTok/YouTube: expose agent-facing fields instead of raw options / upload session state.
    // LIST truncates heavy string fields (~500 chars); full metadata on insights / create / PATCH.
    const posts = rows.map((row) => {
      const r = { ...(row as Record<string, unknown>) }
      const tiktok_options = r.tiktok_options as TikTokOptions | null | undefined
      const youtube_options = r.youtube_options as YouTubeOptions | null | undefined
      delete r.tiktok_options
      delete r.youtube_options
      delete r.youtube_upload_session_uri
      delete r.youtube_bytes_uploaded
      const rawMeta = 'metadata' in r ? r.metadata : undefined
      const { metadata, metadata_truncated } = truncateMetadataForList(rawMeta ?? null)
      const rawContext = 'generation_context' in r ? r.generation_context : undefined
      const { generation_context, generation_context_truncated } = truncateGenerationContextForList(rawContext ?? null)
      const agentKeyId = typeof r.agent_key_id === 'string' ? r.agent_key_id : null
      const base = {
        ...r,
        metadata,
        metadata_truncated,
        producer: typeof r.producer === 'string' ? r.producer : null,
        agent_key_id: agentKeyId,
        agent_key_name: agentKeyId ? (keyNames.get(agentKeyId) ?? null) : null,
        generation_context,
        generation_context_truncated,
      }
      if (r.platform === 'tiktok') {
        return { ...base, ...tiktokAgentFields(tiktok_options ?? null, String(r.status)) }
      }
      if (r.platform === 'youtube') {
        return { ...base, ...youtubeAgentFields(youtube_options ?? null, String(r.status)) }
      }
      return base
    })
    return NextResponse.json({ posts }, { headers: noStoreHeaders })
  } catch (e) {
    return err(e instanceof PostError ? e.status : 500, 'Could not load posts.')
  }
}

// POST { account, caption, mode?: draft|schedule|publish_now, scheduled_at?,
//        type?: 'image' (default) | 'reel' | 'story',
//        images: [url | {data, contentType} | {media_path}] | image_url | media_path   (type 'image')
//        video | video_url: url | {data, contentType} | {media_path}, or media_path,
//        cover? | cover_url? | cover_media_path?, thumb_offset?, share_to_feed?  (type 'reel'),
//        also_accounts?: [username | id]   — same video also posted to these accounts (e.g. TikTok / YouTube),
//        metadata?: object  — optional agent/producer JSON (propagated to also_accounts copies),
//        producer?: string  — producer slug (propagated to also_accounts copies),
//        generation_context?: object  — creative/prompt context (alias: prompts),
//        tiktok?: { mode: 'draft' (default; upload to the TikTok inbox) | 'direct', privacy_level, disable_comment, disable_duet,
//                   disable_stitch, is_aigc, brand_content_toggle, brand_organic_toggle }  (post_info fields only apply to 'direct'),
//        youtube?: { title, description?, tags?, privacyStatus?, playlistId?, categoryId?, madeForKids?, thumbnailUrl? } }
// TikTok/YouTube accounts only take videos; `type` defaults to 'reel' when `account` is TikTok or YouTube.
// media_path comes from POST /api/agent/social/uploads and must be under agent/<this account id>/.
export async function POST(request: Request) {
  const scope = await requireAgentApi(request)
  if (scope instanceof NextResponse) return scope
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  if (!body || typeof body !== 'object') return err(400, 'Body must be JSON.')
  if (typeof body.account !== 'string') return err(422, 'account is required (username or id).')
  const account = await findAccount(body.account)
  if (!account) return err(404, 'Account not found.')
  if (!scopeAllows(scope, account.id)) return err(403, 'This API key is not allowed to post to that account.')
  if (!account.is_active) return err(422, 'Account is disabled.')
  const alsoRaw = body.also_accounts ?? body.also_post_to ?? []
  if (!Array.isArray(alsoRaw) || alsoRaw.length > 5 || alsoRaw.some((r) => typeof r !== 'string')) return err(422, 'also_accounts must be a list of up to 5 account usernames or ids.')
  const alsoAccounts: NonNullable<Awaited<ReturnType<typeof findAccount>>>[] = []
  for (const ref of alsoRaw as string[]) {
    const extra = await findAccount(ref)
    if (!extra) return err(404, `also_accounts: account ${ref} not found.`)
    if (!scopeAllows(scope, extra.id)) return err(403, `also_accounts: this API key is not allowed to post to ${ref}.`)
    if (!extra.is_active) return err(422, `also_accounts: ${ref} is disabled.`)
    if (extra.id !== account.id && !alsoAccounts.some((a) => a.id === extra.id)) alsoAccounts.push(extra)
  }
  const videoOnly = account.platform === 'tiktok' || account.platform === 'youtube'
  const type = body.type ?? body.media_type ?? (videoOnly ? 'reel' : 'image')
  if (type !== 'image' && type !== 'reel' && type !== 'story') return err(422, "type must be 'image', 'reel' or 'story'.")
  const reel = type === 'reel'
  const story = type === 'story'
  if (story && [account, ...alsoAccounts].some((a) => a.platform !== 'instagram')) {
    return err(400, 'Stories are only supported on Instagram accounts.')
  }
  if (!reel && !story && [account, ...alsoAccounts].some((a) => a.platform === 'tiktok' || a.platform === 'youtube')) {
    return err(422, "TikTok and YouTube accounts only take videos (type 'reel').")
  }
  if (story && alsoAccounts.length) {
    return err(400, 'Stories cannot be cross-posted with also_accounts; publish the story on one Instagram account.')
  }
  const conflict = story
    ? (() => {
        const present = (v: unknown) => v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0)
        const keys = ['images', 'image_url', 'video', 'video_url', 'media_path', 'mediaPath'].filter((k) => present(body[k]))
        return keys.length > 1 ? keys : null
      })()
    : conflictingMediaSources(body, reel)
  if (conflict) return err(story ? 400 : 422, `Give only one media source; got ${conflict.join(' and ')}.`)
  const topPath = body.media_path ?? body.mediaPath
  let images: ImageInput[] = Array.isArray(body.images) ? (body.images as ImageInput[]) : []
  if (!reel && !images.length && typeof body.image_url === 'string') images = [body.image_url]
  const topPathIsVideo =
    typeof topPath === 'string' && /\.(mp4|mov)$/i.test(topPath)
  if (!reel && !story && !images.length && topPath !== undefined) images = [{ media_path: topPath } as ImageInput]
  if (story && !images.length && topPath !== undefined && !topPathIsVideo) images = [{ media_path: topPath } as ImageInput]
  const video = (body.video ??
    body.video_url ??
    ((reel || (story && topPathIsVideo)) && topPath !== undefined ? { media_path: topPath } : undefined)) as VideoInput | undefined
  const coverPath = body.cover_media_path
  const cover = (body.cover ?? body.cover_url ?? (coverPath !== undefined ? { media_path: coverPath } : null)) as ImageInput | null
  if (reel) {
    if (!video) return err(422, 'video (https URL, {data, contentType} or media_path) is required for reels.')
    if (images.length) return err(422, 'Reels take one video, not images (use cover for a cover image).')
  } else if (story) {
    if (cover) return err(400, 'Stories do not take a cover image.')
    const hasVideo = Boolean(video)
    if (images.length > 1 || (hasVideo && images.length > 0)) {
      return err(400, 'A story takes a single photo or a single video.')
    }
    if (!hasVideo && images.length < 1) return err(400, 'A story needs a photo or a video.')
  } else if (images.length < 1 || images.length > MAX_MEDIA) return err(422, `images must have 1–${MAX_MEDIA} items.`)
  // Our own agent/ uploads must come in as media_path (ownership check), never as a URL.
  const urlInputs: [string, unknown][] = reel || (story && video)
    ? [['video', video], ['cover', cover]]
    : [...images.map((im, i) => [`images[${i}]`, im] as [string, unknown]), ['cover', cover]]
  for (const [label, input] of urlInputs) {
    if (isOwnAgentUploadUrl(mediaUrlOf(input))) return err(422, `${label}: URLs to direct uploads are not accepted; pass the upload's media_path instead.`)
  }
  // media_path inputs: check format and account prefix before touching storage.
  const pathCheck = (input: unknown, kind: 'image' | 'video'): MediaPathCheck | null => {
    const p = typeof input === 'object' ? mediaPathOf(input) : undefined
    return p === undefined ? null : checkAgentMediaPath(p, account.id, kind)
  }
  const videoCheck = reel || (story && video) ? pathCheck(video, 'video') : null
  const coverCheck = cover ? pathCheck(cover, 'image') : null
  const imageChecks = images.map((image) => pathCheck(image, 'image'))
  for (const [label, c] of [['video', videoCheck], ['cover', coverCheck], ...imageChecks.map((c, i) => [`images[${i}]`, c] as const)] as const) {
    if (c && !c.ok) return err(c.status, `${label}: ${c.error}`)
  }
  const metaParsed = parseOptionalCreateMetadata(body)
  if (!metaParsed.ok) return err(422, metaParsed.error)
  const producerParsed = resolveCreateProducerContext(body, metaParsed.metadata)
  if (!producerParsed.ok) return err(422, producerParsed.error)

  const modeRaw = body.mode ?? 'draft'
  const mode = modeRaw === 'publish_now' ? 'now' : modeRaw
  const candidate = {
    accountId: account.id,
    caption: body.caption ?? '',
    mode,
    scheduledAt: body.scheduled_at ?? body.scheduledAt ?? null,
    mediaType: type,
    thumbOffset: body.thumb_offset ?? null,
    shareToFeed: body.share_to_feed ?? true,
    tiktok: body.tiktok ?? null,
    youtube: body.youtube ?? null,
    alsoAccountIds: alsoAccounts.map((a) => a.id),
    ...(metaParsed.metadata !== undefined ? { metadata: metaParsed.metadata } : {}),
  }
  const prefix = socialMediaPrefix()
  // Validate everything except the media first, so bad requests do not upload anything.
  const placeholders = reel || (story && video) ? [`${prefix}pending-0.mp4`] : images.map((_, i) => `${prefix}pending-${i}.jpg`)
  const precheck = parseCreatePost({ ...candidate, mediaUrls: placeholders, coverUrl: cover ? `${prefix}pending-cover.jpg` : null }, prefix)
  if (!precheck.ok) return err(precheck.status, precheck.error.replace('Invalid mode.', "mode must be 'draft', 'schedule' or 'publish_now'.").replace('thumbOffset', 'thumb_offset').replace('shareToFeed', 'share_to_feed'))

  const mediaUrls: string[] = []
  let coverUrl: string | null = null
  let warnings: string[] = []
  let videoDuration: number | null = null
  // Re-encoded agent/ image originals: deleted only after the post is created.
  const originals: string[] = []
  if (reel || (story && video)) {
    try {
      const kind = story ? 'story' : 'reel'
      const stored = videoCheck?.ok ? await ingestUploadedVideo(videoCheck, kind) : await ingestVideo(video!, kind)
      mediaUrls.push(stored.mediaUrl)
      warnings = stored.info.warnings
      videoDuration = stored.info.durationSeconds
    } catch (e) {
      return err(422, `video: ${e instanceof Error ? e.message : 'invalid video'}`)
    }
    if (cover) {
      try {
        if (coverCheck?.ok) {
          const stored = await ingestUploadedImage(coverCheck)
          originals.push(stored.sourcePath)
          coverUrl = stored.mediaUrl
        } else coverUrl = (await ingestImage(cover)).mediaUrl
      } catch (e) {
        return err(422, `cover: ${e instanceof Error ? e.message : 'invalid image'}`)
      }
    }
  } else {
    for (const [i, image] of images.entries()) {
      const check = imageChecks[i]
      try {
        if (check?.ok) {
          const stored = await ingestUploadedImage(check)
          originals.push(stored.sourcePath)
          mediaUrls.push(stored.mediaUrl)
        } else mediaUrls.push((await ingestImage(image)).mediaUrl)
      } catch (e) {
        return err(422, `images[${i}]: ${e instanceof Error ? e.message : 'invalid image'}`)
      }
    }
  }
  // TikTok checks the length against the creator's max_video_post_duration_sec.
  const tiktokInput = [account, ...alsoAccounts].some((a) => a.platform === 'tiktok') && reel && videoDuration
    ? { ...(typeof body.tiktok === 'object' && body.tiktok ? body.tiktok : {}), video_duration_sec: videoDuration }
    : candidate.tiktok
  const youtubeInput =
    [account, ...alsoAccounts].some((a) => a.platform === 'youtube') && reel
      ? {
          ...(typeof body.youtube === 'object' && body.youtube ? body.youtube : {}),
          ...(videoDuration ? { video_duration_sec: videoDuration } : {}),
        }
      : candidate.youtube
  const parsed = parseCreatePost({ ...candidate, tiktok: tiktokInput, youtube: youtubeInput, mediaUrls, coverUrl }, prefix)
  if (!parsed.ok) return err(parsed.status, parsed.error)
  try {
    // Extra accounts are queued for the cron (never published inline), so one request publishes inline at most once.
    // YouTube uploads are resumable; give inline attempt a solid budget, cron finishes the rest.
    const created = await createSocialPosts(
      {
        ...parsed.value,
        agentKeyId: scope.keyId,
        producer: producerParsed.value.producer,
        generationContext: producerParsed.value.generationContext,
        producerContextRequested: producerParsed.value.requested,
      },
      null,
      {
        reelWaitMs: 60_000,
        youtubeBudgetMs: YOUTUBE_UPLOAD_BUDGET_MS,
      },
    )
    await removeAgentOriginals(originals)
    const name = (id: string) => {
      const a = [account, ...alsoAccounts].find((x) => x.id === id)
      return a ? (a.username ?? a.label) : id
    }
    const describe = (o: AccountOutcome) => {
      if (!o.ok) return { account: name(o.accountId), account_id: o.accountId, status: 'error', http_status: o.status, error: o.error }
      const { post, result } = o
      const ytOpts = 'youtube_options' in post ? (post as { youtube_options?: YouTubeOptions | null }).youtube_options : null
      return {
        id: post.id,
        account: name(post.account_id),
        account_id: post.account_id,
        platform: post.platform,
        type: post.media_type,
        status: result?.status ?? post.status,
        ...(post.platform === 'tiktok' ? tiktokAgentFields(post.tiktok_options, result?.status ?? post.status) : {}),
        ...(post.platform === 'youtube' ? youtubeAgentFields(ytOpts, result?.status ?? post.status) : {}),
        scheduled_at: post.scheduled_at,
        media_urls: post.media_urls,
        metadata: 'metadata' in post ? ((post as { metadata?: unknown }).metadata ?? null) : metaParsed.metadata ?? null,
        producer: 'producer' in post ? ((post as { producer?: string | null }).producer ?? null) : producerParsed.value.producer,
        agent_key_id: 'agent_key_id' in post ? ((post as { agent_key_id?: string | null }).agent_key_id ?? null) : scope.keyId,
        generation_context:
          'generation_context' in post
            ? ((post as { generation_context?: unknown }).generation_context ?? null)
            : producerParsed.value.generationContext,
        ...(reel ? { cover_url: post.cover_url, thumb_offset: post.thumb_offset, share_to_feed: post.share_to_feed } : {}),
        ...(result?.status === 'published' ? { permalink: result.permalink, media_id: result.mediaId || null } : {}),
        ...(result?.status === 'publishing' ? { container_id: result.containerId, message: result.message } : {}),
        ...(result?.status === 'scheduled' ? { message: result.message } : {}),
        ...(result?.status === 'failed' ? { error: result.error } : {}),
      }
    }
    const codes = created.map((o) => outcomeStatus(o, 201))
    // Single account: same body and status as before. Several: 207 when outcomes differ; every entry
    // carries its own status, so a failure on one account never hides that another was created.
    const payload = { ...describe(created[0]), ...(warnings.length ? { warnings } : {}), ...(created.length > 1 ? { also: created.slice(1).map(describe) } : {}) }
    const status = created.length === 1 ? codes[0] : multiStatus(codes)
    return NextResponse.json(payload, { status, headers: noStoreHeaders })
  } catch (e) {
    return err(e instanceof PostError ? e.status : 500, e instanceof Error ? e.message : 'Could not create post.')
  }
}
