import { supabaseAdmin } from '@/lib/supabase'
import { isUndefinedColumnError } from '@/lib/supabase-errors'
import { decryptToken, encryptToken } from './crypto'
import { publishTikTokPost, refreshTikTokAccount } from './tiktok-store'
import type { TikTokOptions } from './tiktok'
import {
  publishYouTubePost,
  refreshYouTubeAccount,
  shouldClearYouTubeSessionOnPublishFailure,
  youtubeFinalizeDbFailureResult,
  YOUTUBE_SESSION_CLEAR,
} from './youtube-store'
import { deferredClaimResetPatch } from './publisher-run'
import { YOUTUBE_UPLOAD_BUDGET_MS, YouTubeApiError, type YouTubeOptions } from './youtube'
import {
  type ApiHost,
  createReelContainer,
  finalizeAlreadyPublishedContainer,
  formatStoryPublishError,
  InstagramContainerKeepError,
  isDefinitiveContainerProcessingError,
  isDefinitiveMetaClientError,
  isInstagramContainerExpiredError,
  isInstagramContainerKeepError,
  isTransientGraphFailure,
  MetaApiError,
  publishInstagramMedia,
  publishReelContainer,
  readContainerStatusCode,
  refreshLongLivedToken,
  waitForReelContainer,
} from './instagram'
import {
  advanceStoryPublish,
  containerPastHardTtl,
  containerPastTtl,
  decideExpiredContainer,
  throwKeepOrExpired,
} from './story-publish'

export const SOCIAL_BUCKET = 'gaveho-social'
/** Without needs_reconnect — deploy-before-migration safe fallback. */
export const ACCOUNT_PUBLIC_COLUMNS_BASE =
  'id,platform,api_host,label,ig_user_id,username,caption_voice,token_expires_at,token_refreshed_at,is_active,created_at,updated_at'
export const ACCOUNT_PUBLIC_COLUMNS =
  'id,platform,api_host,label,ig_user_id,username,caption_voice,token_expires_at,token_refreshed_at,is_active,needs_reconnect,created_at,updated_at'

/** Run an account select/upsert that includes needs_reconnect; retry without it if the column is missing. */
export async function withAccountPublicColumns<T>(
  run: (columns: string) => PromiseLike<{ data: T; error: { code?: string; message?: string } | null }>,
): Promise<{ data: T; error: { code?: string; message?: string } | null }> {
  const primary = await run(ACCOUNT_PUBLIC_COLUMNS)
  if (
    primary.error &&
    isUndefinedColumnError(primary.error) &&
    (primary.error.message ?? '').toLowerCase().includes('needs_reconnect')
  ) {
    console.warn('[social] needs_reconnect column missing; selecting accounts without it')
    return run(ACCOUNT_PUBLIC_COLUMNS_BASE)
  }
  return primary
}

export function socialMediaPrefix() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.replace(/\/$/, '')
  return url ? `${url}/storage/v1/object/public/${SOCIAL_BUCKET}/` : ''
}

type AccountRow = {
  id: string
  platform: string
  api_host: ApiHost | 'tiktok' | 'youtube'
  ig_user_id: string | null
  access_token_encrypted: string
  is_active: boolean
}

async function loadAccountWithToken(accountId: string) {
  const { data, error } = await supabaseAdmin()
    .from('gaveho_social_accounts')
    .select('id,platform,api_host,ig_user_id,access_token_encrypted,is_active')
    .eq('id', accountId)
    .maybeSingle<AccountRow>()
  if (error || !data) throw new Error('Social account not found.')
  if (!data.is_active) throw new Error('Social account is disabled.')
  if (data.platform !== 'instagram' || !data.ig_user_id) throw new Error(`Publishing to ${data.platform} is not supported yet.`)
  return { ...data, token: decryptToken(data.access_token_encrypted) }
}

export type ClaimedPost = {
  id: string
  account_id: string
  caption: string
  media_urls: string[]
  media_type?: 'image' | 'reel' | 'story' | string | null
  cover_url?: string | null
  thumb_offset?: number | null
  share_to_feed?: boolean | null
  container_id?: string | null
  container_created_at?: string | null
  published_media_id?: string | null
  published_permalink?: string | null
  platform?: string | null
  tiktok_options?: TikTokOptions | null
  youtube_options?: YouTubeOptions | null
  youtube_upload_session_uri?: string | null
  youtube_bytes_uploaded?: number | null
  youtube_upload_stall_count?: number | null
  publish_attempts?: number | null
}

export type PublishResult =
  | { id: string; status: 'published'; permalink: string | null; mediaId: string; delivery?: 'inbox' | 'direct' }
  | { id: string; status: 'publishing'; containerId: string; message: string }
  | { id: string; status: 'failed'; error: string }

export const REEL_INLINE_WAIT_MS = 40_000

/**
 * Publishes a post that the caller has already moved to status 'publishing'
 * (claimed atomically), then records the outcome. Reels that are still processing at Meta
 * after `reelWaitMs` stay in 'publishing' with their container_id; the cron resumes them.
 * YouTube uses `youtubeBudgetMs` (default YOUTUBE_UPLOAD_BUDGET_MS), not the reel wait.
 */
export class InstagramContainerPersistError extends Error {
  constructor(message = 'Could not save the Instagram container id.') {
    super(message)
    this.name = 'InstagramContainerPersistError'
  }
}

async function persistPublishingContainer(postId: string, containerId: string) {
  const { data, error } = await supabaseAdmin()
    .from('gaveho_social_posts')
    .update({ container_id: containerId, container_created_at: new Date().toISOString() })
    .eq('id', postId)
    .eq('status', 'publishing')
    .select('id')
  if (error) throw new InstagramContainerPersistError(error.message || 'Could not save the Instagram container id.')
  if (!data?.length) throw new InstagramContainerPersistError()
}

/** Clear container_id only when Meta confirmed ERROR/EXPIRED or the container was never saved. */
export function shouldClearInstagramContainerOnFailure(input: {
  persistFailed: boolean
  igContainer: string | null
  cause: unknown
}): boolean {
  if (input.persistFailed || !input.igContainer) return true
  if (isInstagramContainerKeepError(input.cause)) return false
  return isDefinitiveContainerProcessingError(input.cause) || isInstagramContainerExpiredError(input.cause)
}

const LOCAL_ACCOUNT_ERROR_RE =
  /Social account (is disabled|not found)|Publishing to .+ is not supported|SOCIAL_TOKEN_ENCRYPTION_KEY|Unsupported encrypted token format|unable to authenticate data|Unsupported state or unable to authenticate/i

export const IG_LOCAL_ACCOUNT_RETRY_HINT =
  'Check the Instagram account/connection before retrying.'

function errorText(cause: unknown): string {
  if (cause instanceof Error) return cause.message
  if (cause && typeof cause === 'object' && 'message' in cause) return String((cause as { message: unknown }).message ?? '')
  return String(cause ?? '')
}

/** Local account, token, or encryption-key failures that will not recover by leaving the row in publishing. */
export function isLocalInstagramAccountFailure(cause: unknown): boolean {
  return LOCAL_ACCOUNT_ERROR_RE.test(errorText(cause))
}

function networkFailureCode(cause: unknown): string {
  if (!cause || typeof cause !== 'object' || !('code' in cause)) return ''
  return typeof (cause as { code: unknown }).code === 'string' ? (cause as { code: string }).code : ''
}

/** Node/undici fetch failures that can succeed on the next cron resume. */
export function isInstagramNetworkFailure(cause: unknown): boolean {
  if (!cause || typeof cause !== 'object') return false
  const err = cause as { name?: string; message?: string; cause?: unknown }
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return true
  const code = networkFailureCode(cause)
  if (
    /^(ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EPIPE|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_SOCKET)$/.test(
      code,
    )
  ) {
    return true
  }
  if (/fetch failed|network|socket hang up|ECONNRESET|ETIMEDOUT/i.test(String(err.message ?? ''))) return true
  return err.cause ? isInstagramNetworkFailure(err.cause) : false
}

/**
 * Keep publishing only for transient Graph/network failures. Local account/token errors
 * and unexpected non-Meta errors must fail so the row does not stay publishing forever.
 */
export function isTransientInstagramResumeFailure(cause: unknown): boolean {
  if (cause instanceof MetaApiError) return isTransientGraphFailure(cause)
  return isInstagramNetworkFailure(cause)
}

export function shouldKeepInstagramPublishingOnFailure(input: {
  persistFailed: boolean
  igContainer: string | null
  cause: unknown
  confirmedIgContainerFailure: boolean
  keepContainerFailure: boolean
  metaPublished: boolean
}): boolean {
  if (input.persistFailed || !input.igContainer) return false
  if (input.confirmedIgContainerFailure || input.keepContainerFailure) return false
  if (isDefinitiveMetaClientError(input.cause) || isLocalInstagramAccountFailure(input.cause)) return false
  if (isTransientInstagramResumeFailure(input.cause)) return true
  // Meta already accepted the Story/Reel. Cron can retry the DB save; retry finalizes the same container.
  return input.metaPublished
}

export function formatInstagramPublishFailureMessage(cause: unknown, story: boolean): string {
  const raw = story ? formatStoryPublishError(cause) : cause instanceof Error ? cause.message : 'Publishing failed.'
  if (!isLocalInstagramAccountFailure(cause)) return raw
  if (/check the Instagram account/i.test(raw)) return raw
  return `${raw} ${IG_LOCAL_ACCOUNT_RETRY_HINT}`
}

async function persistPublishedMediaId(postId: string, mediaId: string, permalink: string | null) {
  const { error } = await supabaseAdmin()
    .from('gaveho_social_posts')
    .update({ published_media_id: mediaId, published_permalink: permalink })
    .eq('id', postId)
    .eq('status', 'publishing')
  if (error) throw error
}

async function loadStoredPublishedMedia(post: ClaimedPost) {
  if (post.published_media_id) {
    return { mediaId: post.published_media_id, permalink: post.published_permalink ?? null }
  }
  if (!post.container_id) return { mediaId: null as string | null, permalink: null as string | null }
  const { data } = await supabaseAdmin()
    .from('gaveho_social_posts')
    .select('published_media_id,published_permalink')
    .eq('id', post.id)
    .maybeSingle<{ published_media_id: string | null; published_permalink: string | null }>()
  return { mediaId: data?.published_media_id ?? null, permalink: data?.published_permalink ?? null }
}

async function keepInstagramPublishing(
  postId: string,
  containerId: string,
  message: string,
): Promise<PublishResult> {
  await supabaseAdmin()
    .from('gaveho_social_posts')
    .update({ last_attempt_at: new Date().toISOString() })
    .eq('id', postId)
    .eq('status', 'publishing')
  return { id: postId, status: 'publishing', containerId, message }
}

async function recoverPublishedReel(input: {
  api: { token: string; host: ApiHost }
  igUserId: string
  containerId: string
  containerCreatedAt?: string | null
  publishedMediaId?: string | null
  publishedPermalink?: string | null
}): Promise<{ mediaId: string; permalink: string | null }> {
  const published = await finalizeAlreadyPublishedContainer({
    token: input.api.token,
    host: input.api.host,
    publishedMediaId: input.publishedMediaId,
    publishedPermalink: input.publishedPermalink,
  })
  // Meta already published. A missing insights id must not hold the post in publishing.
  return published
}

export async function publishClaimedPost(
  post: ClaimedPost,
  opts: { reelWaitMs?: number; youtubeBudgetMs?: number } = {},
): Promise<PublishResult> {
  const db = supabaseAdmin()
  let platform: string | null = post.platform ?? null
  let metaPublished = false
  let liveContainerId: string | null = post.container_id ?? null
  try {
    platform = platform ?? (await accountPlatform(post.account_id))
    if (platform === 'tiktok') return await publishTikTokClaimed(post, opts.reelWaitMs ?? REEL_INLINE_WAIT_MS)
    if (platform === 'youtube') {
      return await publishYouTubeClaimed(post, opts.youtubeBudgetMs ?? YOUTUBE_UPLOAD_BUDGET_MS)
    }
    const account = await loadAccountWithToken(post.account_id)
    const api = { token: account.token, host: (account.api_host as ApiHost) ?? 'instagram' }
    let result: { mediaId: string; permalink: string | null }
    const stored = post.media_type === 'reel' || post.media_type === 'story' ? await loadStoredPublishedMedia(post) : { mediaId: null, permalink: null }
    if (post.media_type === 'reel') {
      let containerId = post.container_id ?? null
      let ttlFinalized: { mediaId: string; permalink: string | null } | null = null
      if (containerId && containerPastTtl(post.container_created_at)) {
        const decision = await decideExpiredContainer({
          api,
          containerId,
          containerCreatedAt: post.container_created_at,
          publishedMediaId: stored.mediaId,
        })
        if (decision === 'unconfirmed') {
          return keepInstagramPublishing(
            post.id,
            containerId,
            'Instagram container status is unconfirmed; the publisher cron will finish it (runs every 15 minutes).',
          )
        }
        throwKeepOrExpired(decision)
        if (decision === 'finalize') {
          metaPublished = true
          ttlFinalized = await finalizeAlreadyPublishedContainer({
            token: api.token,
            host: api.host,
            publishedMediaId: stored.mediaId,
            publishedPermalink: stored.permalink,
          })
          liveContainerId = containerId
        }
      }
      if (ttlFinalized) {
        result = ttlFinalized
      } else {
        if (!containerId) {
          containerId = await createReelContainer({
            ...api,
            igUserId: account.ig_user_id!,
            videoUrl: post.media_urls[0],
            caption: post.caption,
            coverUrl: post.cover_url,
            thumbOffset: post.thumb_offset,
            shareToFeed: post.share_to_feed ?? true,
          })
          await persistPublishingContainer(post.id, containerId)
        }
        liveContainerId = containerId
        let state: Awaited<ReturnType<typeof waitForReelContainer>>
        try {
          state = await waitForReelContainer(api, containerId, opts.reelWaitMs ?? REEL_INLINE_WAIT_MS)
        } catch (cause) {
          if (post.container_id && isDefinitiveMetaClientError(cause)) throw new InstagramContainerKeepError()
          throw cause
        }
        if (state === 'in_progress') {
          if (post.container_id && containerPastHardTtl(post.container_created_at)) {
            throw new InstagramContainerKeepError()
          }
          return keepInstagramPublishing(
            post.id,
            containerId,
            'Instagram is still processing the video; the publisher cron will finish it (runs every 15 minutes).',
          )
        }
        if (state === 'published') {
          metaPublished = true
          result = await recoverPublishedReel({
            api,
            igUserId: account.ig_user_id!,
            containerId,
            containerCreatedAt: post.container_created_at,
            publishedMediaId: stored.mediaId,
            publishedPermalink: stored.permalink,
          })
        } else {
          try {
            result = await publishReelContainer({ ...api, igUserId: account.ig_user_id!, containerId })
            metaPublished = true
            if (result.mediaId) await persistPublishedMediaId(post.id, result.mediaId, result.permalink)
          } catch (cause) {
            const status = await readContainerStatusCode(api, containerId).catch(() => undefined)
            if (status === 'PUBLISHED') {
              metaPublished = true
              result = await recoverPublishedReel({
                api,
                igUserId: account.ig_user_id!,
                containerId,
                containerCreatedAt: post.container_created_at,
                publishedMediaId: stored.mediaId,
                publishedPermalink: stored.permalink,
              })
            } else if (status === 'ERROR' || status === 'EXPIRED') {
              throw cause
            } else if (status == null || status === 'FINISHED' || status === 'IN_PROGRESS') {
              if (status != null && isDefinitiveMetaClientError(cause)) throw cause
              if (post.container_id && containerPastHardTtl(post.container_created_at)) {
                throw new InstagramContainerKeepError()
              }
              return keepInstagramPublishing(
                post.id,
                containerId,
                'Instagram publish result is unconfirmed; the publisher cron will finish it (runs every 15 minutes).',
              )
            } else {
              throw cause
            }
          }
        }
      }
    } else if (post.media_type === 'story') {
      const outcome = await advanceStoryPublish({
        api: { ...api, igUserId: account.ig_user_id! },
        mediaUrl: post.media_urls[0],
        containerId: post.container_id,
        containerCreatedAt: post.container_created_at,
        publishedMediaId: stored.mediaId,
        publishedPermalink: stored.permalink,
        waitMs: opts.reelWaitMs ?? REEL_INLINE_WAIT_MS,
        onContainerCreated: async (containerId) => {
          await persistPublishingContainer(post.id, containerId)
          liveContainerId = containerId
        },
        onMediaAccepted: async (media) => {
          await persistPublishedMediaId(post.id, media.mediaId, media.permalink)
        },
      })
      liveContainerId = outcome.containerId
      if (outcome.state === 'in_progress') {
        return keepInstagramPublishing(
          post.id,
          outcome.containerId,
          outcome.video
            ? 'Instagram is still processing the story video; the publisher cron will finish it (runs every 15 minutes).'
            : 'Instagram is still processing the story; the publisher cron will finish it (runs every 15 minutes).',
        )
      }
      metaPublished = true
      if (outcome.mediaId) await persistPublishedMediaId(post.id, outcome.mediaId, outcome.permalink)
      result = { mediaId: outcome.mediaId, permalink: outcome.permalink }
    } else {
      result = await publishInstagramMedia({ ...api, igUserId: account.ig_user_id!, imageUrls: post.media_urls, caption: post.caption })
      metaPublished = true
    }
    const { error } = await db
      .from('gaveho_social_posts')
      .update({
        status: 'published',
        published_media_id: result.mediaId || null,
        published_permalink: result.permalink,
        published_at: new Date().toISOString(),
        error: null,
      })
      .eq('id', post.id)
      .eq('status', 'publishing')
    if (error) throw error
    return { id: post.id, status: 'published', permalink: result.permalink, mediaId: result.mediaId }
  } catch (cause) {
    const message = formatInstagramPublishFailureMessage(cause, post.media_type === 'story')
    console.error('[social] publish failed', { postId: post.id, message })
    const igContainer =
      platform === 'instagram' && (post.media_type === 'story' || post.media_type === 'reel')
        ? (liveContainerId ?? post.container_id ?? null)
        : null
    const persistFailed = cause instanceof InstagramContainerPersistError
    const keepContainerFailure = isInstagramContainerKeepError(cause)
    const confirmedIgContainerFailure =
      persistFailed || isDefinitiveContainerProcessingError(cause) || isInstagramContainerExpiredError(cause)
    // Persist never recorded the container, and media_publish has not run yet: fail so retry can create a new one.
    // Keep publishing only for transient Graph/network failures, or a Meta-already-published save retry.
    // Local account/token/config errors and other unexpected failures must mark the row failed and keep
    // container_id so admin retry resumes the same Story/Reel instead of creating a second one.
    if (
      shouldKeepInstagramPublishingOnFailure({
        persistFailed,
        igContainer,
        cause,
        confirmedIgContainerFailure,
        keepContainerFailure,
        metaPublished,
      })
    ) {
      await db
        .from('gaveho_social_posts')
        .update({ last_attempt_at: new Date().toISOString(), error: message.slice(0, 1000) })
        .eq('id', post.id)
        .eq('status', 'publishing')
      return {
        id: post.id,
        status: 'publishing',
        containerId: igContainer!,
        message: metaPublished
          ? 'Instagram already published this post; the publisher cron will save the result (runs every 15 minutes).'
          : 'Instagram publish is unconfirmed; the publisher cron will finish it (runs every 15 minutes).',
      }
    }
    // Drop container only for persist failure or confirmed ERROR/EXPIRED. TTL/unreadable keeps container_id
    // so admin retry resumes instead of creating a second post. YouTube: clear session only when the
    // upload did not already complete (completed upload + DB finalize failure must keep session URI).
    const clearIgContainer = shouldClearInstagramContainerOnFailure({ persistFailed, igContainer, cause })
    const clearYouTubeSession = shouldClearYouTubeSessionOnPublishFailure(platform, cause)
    await db
      .from('gaveho_social_posts')
      .update({
        status: 'failed',
        error: message.slice(0, 1000),
        ...(clearIgContainer
          ? { container_id: null, container_created_at: null, published_media_id: null, published_permalink: null }
          : {}),
        ...(clearYouTubeSession ? YOUTUBE_SESSION_CLEAR : {}),
      })
      .eq('id', post.id)
      .eq('status', 'publishing')
    return { id: post.id, status: 'failed', error: message }
  }
}

async function accountPlatform(accountId: string) {
  const { data } = await supabaseAdmin().from('gaveho_social_accounts').select('platform').eq('id', accountId).maybeSingle<{ platform: string }>()
  return data?.platform ?? 'instagram'
}

async function publishTikTokClaimed(post: ClaimedPost, waitMs: number): Promise<PublishResult> {
  const db = supabaseAdmin()
  if (post.media_type !== 'reel') throw new Error('TikTok posts must be videos.')
  const outcome = await publishTikTokPost(post, waitMs)
  if (outcome.state === 'in_progress') {
    await db.from('gaveho_social_posts').update({ last_attempt_at: new Date().toISOString() }).eq('id', post.id).eq('status', 'publishing')
    const message =
      outcome.mode === 'draft'
        ? 'TikTok is still receiving the video for the inbox; the publisher cron will finish it (runs every 15 minutes).'
        : 'TikTok is still processing the video; the publisher cron will finish it (runs every 15 minutes).'
    return { id: post.id, status: 'publishing', containerId: outcome.publishId, message }
  }
  // Inbox uploads end at SEND_TO_USER_INBOX: stored as 'published' (no permalink) with the marker in tiktok_options.
  const inbox = outcome.delivery === 'inbox'
  const { error } = await db
    .from('gaveho_social_posts')
    .update({
      status: 'published',
      published_media_id: outcome.mediaId,
      published_permalink: outcome.permalink,
      published_at: new Date().toISOString(),
      error: null,
      ...(inbox ? { tiktok_options: { ...(post.tiktok_options ?? {}), mode: 'draft', delivery: 'inbox', inbox_sent_at: new Date().toISOString() } } : {}),
    })
    .eq('id', post.id)
    .eq('status', 'publishing')
  if (error) throw error
  return { id: post.id, status: 'published', permalink: outcome.permalink, mediaId: outcome.mediaId, delivery: outcome.delivery }
}

async function publishYouTubeClaimed(post: ClaimedPost, waitMs: number): Promise<PublishResult> {
  const db = supabaseAdmin()
  if (post.media_type !== 'reel') throw new Error('YouTube posts must be videos.')
  let outcome: Awaited<ReturnType<typeof publishYouTubePost>>
  try {
    outcome = await publishYouTubePost(post, waitMs)
  } catch (e) {
    // Fresh claim with no session and not enough time to init: restore scheduled so stale recovery
    // does not mark the row failed.
    if (
      e instanceof YouTubeApiError &&
      e.code === 'insufficient_upload_budget' &&
      !post.youtube_upload_session_uri &&
      !post.container_id
    ) {
      await db
        .from('gaveho_social_posts')
        .update(deferredClaimResetPatch(post.publish_attempts))
        .eq('id', post.id)
        .eq('status', 'publishing')
        .is('container_id', null)
        .is('youtube_upload_session_uri', null)
      return {
        id: post.id,
        status: 'publishing',
        containerId: 'youtube:deferred',
        message: 'YouTube upload deferred for lack of time budget; the publisher cron will retry.',
      }
    }
    throw e
  }
  if (outcome.state === 'in_progress') {
    await db
      .from('gaveho_social_posts')
      .update({
        last_attempt_at: new Date().toISOString(),
        youtube_bytes_uploaded: outcome.bytesUploaded,
        youtube_upload_session_uri: outcome.sessionUri,
      })
      .eq('id', post.id)
      .eq('status', 'publishing')
    return {
      id: post.id,
      status: 'publishing',
      containerId: post.container_id ?? 'youtube:uploading',
      message: 'YouTube upload in progress; the publisher cron will continue it (runs every 15 minutes).',
    }
  }
  const { data, error } = await db
    .from('gaveho_social_posts')
    .update({
      status: 'published',
      published_media_id: outcome.mediaId,
      published_permalink: outcome.permalink,
      published_at: new Date().toISOString(),
      error: null,
      youtube_options: outcome.youtube_options,
      ...YOUTUBE_SESSION_CLEAR,
      container_id: outcome.mediaId,
    })
    .eq('id', post.id)
    .eq('status', 'publishing')
    .select('id')
  if (error) {
    // Video is already on YouTube — do not throw into the outer catch (that would clear
    // the session and force a duplicate re-upload). Keep session URI so cron resume
    // hits queryUploadOffset → complete → finalize idempotently.
    console.error('[social] YouTube upload complete but DB finalize failed; keeping session', {
      postId: post.id,
      mediaId: outcome.mediaId,
      message: error.message,
    })
    await db
      .from('gaveho_social_posts')
      .update({
        container_id: outcome.mediaId,
        youtube_options: outcome.youtube_options,
        last_attempt_at: new Date().toISOString(),
      })
      .eq('id', post.id)
      .eq('status', 'publishing')
    return youtubeFinalizeDbFailureResult(post.id, outcome.mediaId)
  }
  if (!data?.length) {
    // Idempotent success: another worker already finalized with the same media id.
    const { data: existing } = await db
      .from('gaveho_social_posts')
      .select('status,published_media_id,published_permalink')
      .eq('id', post.id)
      .maybeSingle<{ status: string; published_media_id: string | null; published_permalink: string | null }>()
    if (existing?.status === 'published' && existing.published_media_id === outcome.mediaId) {
      return {
        id: post.id,
        status: 'published',
        permalink: existing.published_permalink ?? outcome.permalink,
        mediaId: outcome.mediaId,
      }
    }
    console.error('[social] YouTube publish conflict: 0-row update for post', post.id)
    return {
      id: post.id,
      status: 'failed',
      error: 'Conflicto al finalizar la publicación en YouTube (el post ya no estaba en publishing).',
    }
  }
  return { id: post.id, status: 'published', permalink: outcome.permalink, mediaId: outcome.mediaId }
}

export async function refreshAccountToken(accountId: string) {
  const platform = await accountPlatform(accountId)
  if (platform === 'tiktok') {
    const { expiresAt } = await refreshTikTokAccount(accountId, true)
    return { expiresAt }
  }
  if (platform === 'youtube') {
    const { expiresAt } = await refreshYouTubeAccount(accountId, true)
    return { expiresAt }
  }
  const db = supabaseAdmin()
  const account = await loadAccountWithToken(accountId)
  if (account.api_host === 'facebook') throw new Error('Facebook-login tokens are not refreshable here; paste a new token instead.')
  const fresh = await refreshLongLivedToken(account.token)
  const { error } = await db
    .from('gaveho_social_accounts')
    .update({ access_token_encrypted: encryptToken(fresh.accessToken), token_expires_at: fresh.expiresAt, token_refreshed_at: new Date().toISOString() })
    .eq('id', accountId)
  if (error) throw error
  return { expiresAt: fresh.expiresAt }
}
