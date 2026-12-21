import { isUndefinedColumnError } from '@/lib/supabase-errors'
import { supabaseAdmin } from '@/lib/supabase'
import {
  isMetadataConstraintViolationError,
  isMetadataStorageUnavailableError,
  METADATA_SIZE_LIMIT_MESSAGE,
  METADATA_STORAGE_UNAVAILABLE,
} from './post-metadata'
import { type ClaimedPost, publishClaimedPost } from './store'
import { defaultTikTokMode } from './tiktok'
import { resolveYouTubeTitle, type YouTubeOptions } from './youtube'
import { isStoryVideoUrl } from './instagram'
import { httpReader, inspectVideo, VideoError } from './video'
import { storyPlatformError, type CreatePostInput } from './validation'

export const POST_LIST_COLUMNS =
  'id,account_id,platform,caption,media_urls,media_type,cover_url,thumb_offset,share_to_feed,status,scheduled_at,published_at,published_media_id,published_permalink,error,created_at,account:gaveho_social_accounts(label,username)'

export const POST_LIST_COLUMNS_WITH_METADATA = `${POST_LIST_COLUMNS},metadata`

export class PostError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

const STORY_MIGRATION_MESSAGE =
  'Stories need the Instagram Stories migration (media_type story). Apply supabase/migrations/20261221003836_gaveho_social_stories.sql, then retry.'

/** True when insert failed because media_type=story is not allowed yet (migration not applied). */
export function isStoryMediaTypeCheckError(
  error: { code?: string; message?: string } | null | undefined,
  mediaType?: string | null,
): boolean {
  if (!error || mediaType !== 'story') return false
  const msg = (error.message ?? '').toLowerCase()
  const checkFailed = error.code === '23514' || msg.includes('check constraint')
  if (!checkFailed) return false
  return (
    msg.includes('gaveho_social_posts_media_type_check') ||
    msg.includes('media_type') ||
    msg.includes('gaveho_social_posts_story_')
  )
}

function storyInsertErrorStatus(error: { code?: string; message?: string } | null | undefined, mediaType?: string | null) {
  return isStoryMediaTypeCheckError(error, mediaType) ? 503 : 500
}

function storyInsertErrorMessage(error: { code?: string; message?: string } | null | undefined, mediaType?: string | null) {
  return isStoryMediaTypeCheckError(error, mediaType) ? STORY_MIGRATION_MESSAGE : 'Could not save post.'
}

/** Reject stored Story videos that exceed 3–60 s or 100 MB (admin create reuses already-uploaded URLs). */
export async function enforceStoryVideoLimits(mediaUrl: string) {
  if (!isStoryVideoUrl(mediaUrl)) return
  try {
    await inspectVideo(await httpReader(mediaUrl), 'story')
  } catch (e) {
    throw new PostError(422, e instanceof VideoError ? e.message : 'Could not read the story video.')
  }
}

const BASE_POST_COLUMNS =
  'id,account_id,platform,caption,media_urls,media_type,cover_url,thumb_offset,share_to_feed,container_id,container_created_at,status,scheduled_at'
const BASE_POST_COLUMNS_WITH_METADATA = `${BASE_POST_COLUMNS},metadata`

export type CreateOptions = {
  reelWaitMs?: number
  /** YouTube resumable budget; must fit the route maxDuration (agent/cron use ~200 s). */
  youtubeBudgetMs?: number
  /** Queue instead of publishing inline: the publisher cron picks it up within ~15 minutes. */
  enqueue?: boolean
}

/** Shared post creation (admin UI + agent API): draft / scheduled insert, or claim as 'publishing' and publish now. */
export async function createSocialPost(input: CreatePostInput, createdBy: string | null, opts: CreateOptions = {}) {
  const db = supabaseAdmin()
  const { data: account } = await db.from('gaveho_social_accounts').select('id,platform,is_active').eq('id', input.accountId).maybeSingle()
  if (!account?.is_active) throw new PostError(422, 'Account not found or disabled.')
  const tiktok = account.platform === 'tiktok'
  const youtube = account.platform === 'youtube'
  if (input.mediaType === 'story') {
    const storyErr = storyPlatformError(account.platform)
    if (storyErr) throw new PostError(400, storyErr)
    await enforceStoryVideoLimits(input.mediaUrls[0])
  }
  if ((tiktok || youtube) && input.mediaType !== 'reel') {
    throw new PostError(422, `${tiktok ? 'TikTok' : 'YouTube'} accounts only take videos (type reel).`)
  }
  const queued = input.mode === 'now' && opts.enqueue
  const status = input.mode === 'draft' ? 'draft' : input.mode === 'schedule' || queued ? 'scheduled' : 'publishing'
  const hasMetadata = input.metadata != null && typeof input.metadata === 'object' && !Array.isArray(input.metadata)

  let youtubeOptions: YouTubeOptions | null = null
  if (youtube) {
    youtubeOptions = { ...(input.youtube ?? {}) }
    try {
      youtubeOptions.title = resolveYouTubeTitle(youtubeOptions, input.caption)
    } catch {
      throw new PostError(422, 'youtube.title is required (or provide a caption whose first line is a valid title).')
    }
    if (!youtubeOptions.privacyStatus) youtubeOptions.privacyStatus = 'private'
    if (youtubeOptions.madeForKids == null) youtubeOptions.madeForKids = false
  }

  const row: Record<string, unknown> = {
    account_id: account.id,
    platform: account.platform,
    caption: input.caption,
    media_urls: input.mediaUrls,
    media_type: input.mediaType,
    cover_url: input.coverUrl,
    thumb_offset: input.thumbOffset,
    share_to_feed: input.shareToFeed,
    // Only TikTok/YouTube rows touch their options columns, so Instagram keeps working before those migrations are applied.
    ...(tiktok ? { tiktok_options: { ...(input.tiktok ?? {}), mode: input.tiktok?.mode ?? defaultTikTokMode() } } : {}),
    ...(youtube && youtubeOptions ? { youtube_options: youtubeOptions } : {}),
    status,
    scheduled_at: queued ? new Date().toISOString() : input.scheduledAt,
    created_by: createdBy,
    publish_attempts: status === 'publishing' ? 1 : 0,
    last_attempt_at: status === 'publishing' ? new Date().toISOString() : null,
  }
  if (hasMetadata) row.metadata = input.metadata

  const selectCols = (withMeta: boolean) => {
    const base = withMeta ? BASE_POST_COLUMNS_WITH_METADATA : BASE_POST_COLUMNS
    if (tiktok) return `${base},tiktok_options`
    if (youtube) return `${base},youtube_options`
    return base
  }

  let { data: post, error } = await db
    .from('gaveho_social_posts')
    .insert(row)
    .select(selectCols(hasMetadata))
    .single<ClaimedPost & { status: string; scheduled_at: string | null; metadata?: Record<string, unknown> | null }>()

  // Column missing: never silently drop requested metadata; posts without metadata still create.
  if (error && isUndefinedColumnError(error)) {
    if (hasMetadata) {
      throw new PostError(503, METADATA_STORAGE_UNAVAILABLE)
    }
    const retry = await db
      .from('gaveho_social_posts')
      .insert(row)
      .select(selectCols(false))
      .single<ClaimedPost & { status: string; scheduled_at: string | null }>()
    post = retry.data
    error = retry.error
  }

  if (error || !post) {
    if (hasMetadata && isMetadataConstraintViolationError(error)) {
      throw new PostError(422, METADATA_SIZE_LIMIT_MESSAGE)
    }
    if (hasMetadata && isMetadataStorageUnavailableError(error)) {
      throw new PostError(503, METADATA_STORAGE_UNAVAILABLE)
    }
    throw new PostError(storyInsertErrorStatus(error, input.mediaType), storyInsertErrorMessage(error, input.mediaType))
  }
  if (queued) return { post, result: { id: post.id, status: 'scheduled' as const, message: 'Queued: the publisher cron publishes it within ~15 minutes.' } }
  if (status !== 'publishing') return { post, result: null }
  return {
    post,
    result: await publishClaimedPost(post, {
      reelWaitMs: opts.reelWaitMs,
      youtubeBudgetMs: opts.youtubeBudgetMs,
    }),
  }
}

export type AccountOutcome =
  | { accountId: string; ok: true; post: Awaited<ReturnType<typeof createSocialPost>>['post']; result: Awaited<ReturnType<typeof createSocialPost>>['result'] }
  | { accountId: string; ok: false; status: number; error: string }

export type CreateSocialPostFn = typeof createSocialPost

export type CreateSocialPostsDeps = {
  /** Override insert/publish (tests). Default: {@link createSocialPost}. */
  createOne?: CreateSocialPostFn
  /** Override account lookup (tests). */
  loadAccounts?: (
    ids: string[],
  ) => Promise<Array<{ id: string; platform: string; is_active: boolean }> | null>
}

/**
 * Creates the post for input.accountId and one copy per input.alsoAccountIds (e.g. the same video on
 * Instagram and TikTok). Every account is validated before anything is inserted; after that each account
 * succeeds or fails on its own (a failure never hides another account's success).
 * Extra accounts are always queued for the cron (no inline publish), so a request publishes inline at most
 * once and stays within the route's maxDuration. `enqueueTikTok` also queues a TikTok primary.
 * Metadata (when present) is copied onto every also_accounts row.
 */
export async function createSocialPosts(
  input: CreatePostInput,
  createdBy: string | null,
  opts: { reelWaitMs?: number; youtubeBudgetMs?: number; enqueueTikTok?: boolean } = {},
  deps: CreateSocialPostsDeps = {},
): Promise<AccountOutcome[]> {
  const createOne = deps.createOne ?? createSocialPost
  if (input.mediaType === 'story' && input.alsoAccountIds.some((id) => id !== input.accountId)) {
    throw new PostError(400, 'Stories cannot be cross-posted with alsoAccountIds; publish the story on one Instagram account.')
  }
  const ids = [input.accountId, ...input.alsoAccountIds.filter((id) => id !== input.accountId)]
  const data =
    (await (deps.loadAccounts
      ? deps.loadAccounts(ids)
      : supabaseAdmin()
          .from('gaveho_social_accounts')
          .select('id,platform,is_active')
          .in('id', ids)
          .then((r) => r.data))) ?? null
  for (const id of ids) {
    const a = data?.find((x) => x.id === id)
    if (!a?.is_active) throw new PostError(422, 'Account not found or disabled.')
    if (input.mediaType === 'story') {
      const storyErr = storyPlatformError(a.platform)
      if (storyErr) throw new PostError(400, storyErr)
    }
    if ((a.platform === 'tiktok' || a.platform === 'youtube') && input.mediaType !== 'reel') {
      throw new PostError(422, `${a.platform === 'tiktok' ? 'TikTok' : 'YouTube'} accounts only take videos (type reel).`)
    }
  }
  const outcomes: AccountOutcome[] = []
  for (const [i, id] of ids.entries()) {
    const platform = data?.find((x) => x.id === id)?.platform
    // Extra accounts + TikTok/YouTube primary when enqueueTikTok: queue for the cron (Vercel time budget).
    const enqueue =
      i > 0 ||
      (opts.enqueueTikTok === true && (platform === 'tiktok' || platform === 'youtube'))
    try {
      // Spread copies metadata onto every also_accounts row (independent DB inserts).
      const { post, result } = await createOne({ ...input, accountId: id, alsoAccountIds: [] }, createdBy, {
        reelWaitMs: opts.reelWaitMs,
        youtubeBudgetMs: opts.youtubeBudgetMs,
        enqueue,
      })
      outcomes.push({ accountId: id, ok: true, post, result })
    } catch (e) {
      if (i === 0 && ids.length === 1) throw e
      outcomes.push({ accountId: id, ok: false, status: e instanceof PostError ? e.status : 500, error: e instanceof Error ? e.message : 'Could not create post.' })
    }
  }
  return outcomes
}

/** HTTP status for a multi-account create: the single status when all agree, 207 when they differ. */
export function outcomeStatus(o: AccountOutcome, created = 200) {
  if (!o.ok) return o.status
  const s = o.result?.status
  return s === 'failed' ? 502 : s === 'publishing' || s === 'scheduled' ? 202 : created
}

export function multiStatus(codes: number[]) {
  return codes.every((c) => c === codes[0]) ? codes[0] : 207
}

export async function listSocialPosts(filter: { status?: string; accountId?: string; accountIds?: string[]; limit?: number } = {}) {
  if (filter.accountIds && filter.accountIds.length === 0) return []
  const run = (columns: string) => {
    let q = supabaseAdmin().from('gaveho_social_posts').select(columns).order('created_at', { ascending: false }).limit(filter.limit ?? 50)
    if (filter.status) q = q.eq('status', filter.status)
    if (filter.accountId) q = q.eq('account_id', filter.accountId)
    if (filter.accountIds) q = q.in('account_id', filter.accountIds)
    return q
  }
  // Prefer metadata + platform option columns; fall back when additive columns are missing.
  let { data, error } = await run(`${POST_LIST_COLUMNS_WITH_METADATA},tiktok_options,youtube_options`)
  if (error && isUndefinedColumnError(error)) {
    const msg = (error.message ?? '').toLowerCase()
    if (msg.includes('youtube_options')) {
      ;({ data, error } = await run(`${POST_LIST_COLUMNS_WITH_METADATA},tiktok_options`))
    }
    if (error && isUndefinedColumnError(error) && (error.message ?? '').toLowerCase().includes('metadata')) {
      ;({ data, error } = await run(`${POST_LIST_COLUMNS},tiktok_options`))
    }
  }
  if (error) ({ data, error } = await run(POST_LIST_COLUMNS))
  if (error) throw new PostError(500, 'Could not load posts.')
  return data as unknown as Record<string, unknown>[] | null
}

/**
 * Atomically merge/replace post.metadata via service_role RPC.
 * Returns the resulting metadata, or throws PostError (404 / 422 / 503 / 500).
 * The RPC rejects merged results > 32 KiB before UPDATE; CHECK violations (23514) also map to 422.
 */
export async function patchSocialPostMetadata(
  postId: string,
  patch: Record<string, unknown>,
  replace: boolean,
): Promise<Record<string, unknown> | null> {
  const { data, error } = await supabaseAdmin().rpc('gaveho_patch_social_post_metadata', {
    p_post_id: postId,
    p_patch: patch,
    p_replace: replace,
  })
  if (error) {
    if (isMetadataConstraintViolationError(error)) {
      throw new PostError(422, METADATA_SIZE_LIMIT_MESSAGE)
    }
    if (isMetadataStorageUnavailableError(error)) {
      throw new PostError(503, METADATA_STORAGE_UNAVAILABLE)
    }
    console.error('[social] patch metadata rpc:', error.message)
    throw new PostError(500, 'Could not update metadata.')
  }
  // RPC returns null when the row does not exist.
  if (data === null) throw new PostError(404, 'Post not found.')
  return data as Record<string, unknown> | null
}

/** Clear metadata column (set to SQL null). */
export async function clearSocialPostMetadata(postId: string): Promise<void> {
  const { data, error } = await supabaseAdmin()
    .from('gaveho_social_posts')
    .update({ metadata: null })
    .eq('id', postId)
    .select('id')
    .maybeSingle<{ id: string }>()
  if (error) {
    if (isMetadataStorageUnavailableError(error) || isUndefinedColumnError(error)) {
      throw new PostError(503, METADATA_STORAGE_UNAVAILABLE)
    }
    console.error('[social] clear metadata:', error.message)
    throw new PostError(500, 'Could not update metadata.')
  }
  if (!data) throw new PostError(404, 'Post not found.')
}
