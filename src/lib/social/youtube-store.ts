import { supabaseAdmin } from '@/lib/supabase'
import { isUndefinedColumnError } from '@/lib/supabase-errors'
import { decryptToken, encryptToken } from './crypto'
import {
  addVideoToPlaylist,
  fetchYouTubeVideoStatistics,
  initResumableUpload,
  assertYouTubeSourceVideoUrl,
  isLikelyYouTubeShort,
  isYouTubeAuthError,
  isYouTubeQuotaError,
  queryUploadOffset,
  refreshYouTubeAccessToken,
  resolveYouTubeDescription,
  resolveYouTubeTitle,
  shouldRecreateYouTubeSessionOnExpired,
  streamResumableUpload,
  youtubeOutcomeUnknownError,
  youtubeResumeOnTransientError,
  YOUTUBE_AUDIT_NOTE,
  YOUTUBE_DEFAULT_CATEGORY,
  YOUTUBE_MAX_PUBLISH_ATTEMPTS,
  YOUTUBE_MAX_STALL_CLAIMS,
  YOUTUBE_MIN_START_BUDGET_MS,
  YOUTUBE_UPLOAD_BUDGET_MS,
  YOUTUBE_UPLOADING_MARKER,
  youtubePermalink,
  youtubeShortsPermalink,
  type QueryUploadOffsetResult,
  type YouTubeOptions,
  type YouTubeTokens,
  YouTubeApiError,
} from './youtube'

type YouTubeAccountRow = {
  id: string
  platform: string
  username: string | null
  label: string
  is_active: boolean
  needs_reconnect: boolean | null
  access_token_encrypted: string
  refresh_token_encrypted: string | null
  token_expires_at: string | null
}

const REFRESH_SKEW_MS = 5 * 60 * 1000

/** Agent key that receives newly connected YouTube accounts. Never grant Cadenza. */
export const GAVEHO_AGENT_KEY_PREFIX = 'gsk_1egJQsdK'
/** @deprecated Name is not used for grant selection; prefix-only. Kept for tests/docs. */
export const GAVEHO_AGENT_KEY_NAME = 'GAVEHO Agent'
export const CADENZA_AGENT_KEY_PREFIX = 'gsk_yWgxPEHj'

const YT_ACCOUNT_COLS =
  'id,platform,username,label,is_active,needs_reconnect,access_token_encrypted,refresh_token_encrypted,token_expires_at'
const YT_ACCOUNT_COLS_NO_RECONNECT =
  'id,platform,username,label,is_active,access_token_encrypted,refresh_token_encrypted,token_expires_at'

export function youtubeTokenColumns(
  tokens: YouTubeTokens,
  keepRefresh?: string | null,
  opts?: { includeNeedsReconnect?: boolean },
) {
  const refresh = tokens.refreshToken ?? keepRefresh ?? null
  const cols: Record<string, string | boolean> = {
    access_token_encrypted: encryptToken(tokens.accessToken),
    ...(refresh ? { refresh_token_encrypted: encryptToken(refresh) } : {}),
    token_expires_at: tokens.expiresAt,
    token_scope: tokens.scope,
    token_refreshed_at: new Date().toISOString(),
  }
  // Omit when the column is known missing (deploy-before-migration); default includes it.
  if (opts?.includeNeedsReconnect !== false) cols.needs_reconnect = false
  return cols
}

function isNeedsReconnectColumnMissing(error: { code?: string; message?: string } | null | undefined) {
  return (
    Boolean(error) &&
    isUndefinedColumnError(error) &&
    (error!.message ?? '').toLowerCase().includes('needs_reconnect')
  )
}

async function loadYouTubeAccount(accountId: string) {
  const db = supabaseAdmin()
  const primary = await db
    .from('gaveho_social_accounts')
    .select(YT_ACCOUNT_COLS)
    .eq('id', accountId)
    .maybeSingle<YouTubeAccountRow>()
  let data = primary.data
  let error = primary.error
  if (isNeedsReconnectColumnMissing(error)) {
    console.warn('[youtube] needs_reconnect column missing; loading account without it')
    const fallback = await db
      .from('gaveho_social_accounts')
      .select(YT_ACCOUNT_COLS_NO_RECONNECT)
      .eq('id', accountId)
      .maybeSingle<Omit<YouTubeAccountRow, 'needs_reconnect'> & { needs_reconnect?: never }>()
    error = fallback.error
    data = fallback.data ? { ...fallback.data, needs_reconnect: null } : null
  }
  if (error || !data) throw new Error('Social account not found.')
  if (data.platform !== 'youtube') throw new Error('Not a YouTube account.')
  return data
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Google often returns the same refresh_token; concurrent waiters must key off
 * access-token freshness (token_expires_at), not ciphertext changes.
 */
export function isYouTubeAccessTokenFresh(
  row: { token_expires_at: string | null },
  nowMs = Date.now(),
  skewMs = REFRESH_SKEW_MS,
) {
  return Boolean(row.token_expires_at && new Date(row.token_expires_at).getTime() - nowMs > skewMs)
}

const isFresh = (row: Pick<YouTubeAccountRow, 'token_expires_at'>) => isYouTubeAccessTokenFresh(row)
const current = (row: YouTubeAccountRow) => ({
  token: decryptToken(row.access_token_encrypted),
  expiresAt: row.token_expires_at!,
  username: row.username,
})

/**
 * Preserve auth/quota YouTubeApiError and network errors so callers can classify
 * them (invalid_grant → needs_reconnect; TypeError/ECONN* → transient resume).
 * Non-API failures wrap with `{ cause }` so isTransientYouTubeError still sees the root.
 */
export function rethrowYouTubeRefreshFailure(e: unknown): never {
  if (e instanceof YouTubeApiError) throw e
  throw new Error(
    `YouTube token refresh failed (reconnect the account if this persists): ${e instanceof Error ? e.message : 'unknown error'}`,
    { cause: e },
  )
}

export async function markYouTubeNeedsReconnect(accountId: string) {
  const { error } = await supabaseAdmin()
    .from('gaveho_social_accounts')
    .update({ needs_reconnect: true })
    .eq('id', accountId)
    .eq('platform', 'youtube')
  if (error && isUndefinedColumnError(error)) {
    console.warn('[youtube] needs_reconnect column missing; could not mark reconnect')
  }
}

/**
 * Returns a usable access token, refreshing when needed.
 * Serializes refreshes with the same lease RPC as TikTok.
 */
export async function refreshYouTubeAccount(
  accountId: string,
  force = true,
): Promise<{ token: string; expiresAt: string; username: string | null }> {
  const db = supabaseAdmin()
  const row = await loadYouTubeAccount(accountId)
  if (!row.is_active) throw new Error('Social account is disabled.')
  if (row.needs_reconnect) {
    throw new YouTubeApiError(
      'invalid_grant',
      'La conexión de YouTube expiró o fue revocada. Reconecta la cuenta en /admin/social/settings.',
      401,
    )
  }
  if (!force && isFresh(row)) return current(row)
  if (!row.refresh_token_encrypted) {
    await markYouTubeNeedsReconnect(accountId)
    throw new Error('YouTube account has no refresh token; reconnect it in /admin/social/settings.')
  }

  const { data: locked, error: lockError } = await db.rpc('gaveho_try_lock_social_token_refresh', {
    p_account_id: accountId,
    p_lease_seconds: 30,
  })
  if (lockError) throw new Error('Could not lock the YouTube token for refresh (is the migration applied?).')
  if (!locked) {
    for (let i = 0; i < 20; i++) {
      await sleep(1000)
      const again = await loadYouTubeAccount(accountId)
      // Google may keep the same refresh_token; wait for a fresh access token.
      if (isFresh(again)) return current(again)
    }
    throw new Error('Timed out waiting for a concurrent YouTube token refresh.')
  }
  try {
    const latest = await loadYouTubeAccount(accountId)
    // Concurrent winner may have refreshed without rotating refresh_token.
    // Compare access token / expiry — not refresh_token — so force refresh still runs
    // when our own row is already fresh and nobody else won the race.
    if (
      isFresh(latest) &&
      (latest.access_token_encrypted !== row.access_token_encrypted ||
        latest.token_expires_at !== row.token_expires_at)
    ) {
      return current(latest)
    }
    const plainRefresh = decryptToken(latest.refresh_token_encrypted!)
    let tokens: YouTubeTokens
    try {
      tokens = await refreshYouTubeAccessToken(plainRefresh)
    } catch (e) {
      if (isYouTubeAuthError(e)) await markYouTubeNeedsReconnect(accountId)
      rethrowYouTubeRefreshFailure(e)
    }
    const withReconnect = {
      ...youtubeTokenColumns(tokens, plainRefresh),
      token_refresh_locked_until: null,
    }
    let { data, error } = await db
      .from('gaveho_social_accounts')
      .update(withReconnect)
      .eq('id', accountId)
      .eq('refresh_token_encrypted', latest.refresh_token_encrypted!)
      .select('id')
    if (isNeedsReconnectColumnMissing(error)) {
      console.warn('[youtube] needs_reconnect column missing; refreshing tokens without it')
      const retry = await db
        .from('gaveho_social_accounts')
        .update({
          ...youtubeTokenColumns(tokens, plainRefresh, { includeNeedsReconnect: false }),
          token_refresh_locked_until: null,
        })
        .eq('id', accountId)
        .eq('refresh_token_encrypted', latest.refresh_token_encrypted!)
        .select('id')
      data = retry.data
      error = retry.error
    }
    if (error) throw error
    if (data?.length) return { token: tokens.accessToken, expiresAt: tokens.expiresAt, username: latest.username }
    const winner = await loadYouTubeAccount(accountId)
    if (isFresh(winner)) return current(winner)
    throw new Error('YouTube token changed during refresh; try again.')
  } finally {
    await db.from('gaveho_social_accounts').update({ token_refresh_locked_until: null }).eq('id', accountId)
  }
}

export const getYouTubeAccessToken = (accountId: string) => refreshYouTubeAccount(accountId, false)

export type AgentKeyRowForGrant = {
  id: string
  name: string | null
  key_prefix: string
  allowed_account_ids: string[] | null
}

/**
 * Pure selection: which key (if any) should receive a newly connected YouTube account.
 * Only the GAVEHO Agent key by exact key_prefix. Never Cadenza (defense in depth).
 */
export function selectGavehoAgentKeyForYouTubeGrant(
  keys: AgentKeyRowForGrant[],
): AgentKeyRowForGrant | null {
  const target = keys.find((k) => k.key_prefix === GAVEHO_AGENT_KEY_PREFIX) ?? null
  if (!target) return null
  if (target.key_prefix === CADENZA_AGENT_KEY_PREFIX) return null
  return target
}

export function appendAccountIfMissing(
  allowed: string[] | null | undefined,
  accountId: string,
): { next: string[]; changed: boolean } {
  const list = Array.isArray(allowed) ? [...allowed] : []
  if (list.includes(accountId)) return { next: list, changed: false }
  list.push(accountId)
  return { next: list, changed: true }
}

/**
 * After a successful YouTube connect, grant the account to the "GAVEHO Agent" key only.
 * Skips silently if the key is missing. Never touches the Cadenza key (or any other).
 * Legacy env key (all accounts) needs no DB grant.
 */
export async function autoGrantYouTubeToGavehoAgent(accountId: string): Promise<{ granted: boolean; reason: string }> {
  const db = supabaseAdmin()
  const { data: keys, error } = await db
    .from('gaveho_social_agent_keys')
    .select('id,name,key_prefix,allowed_account_ids,revoked_at')
    .is('revoked_at', null)
  if (error || !keys?.length) return { granted: false, reason: 'no_keys' }

  const target = selectGavehoAgentKeyForYouTubeGrant(keys as AgentKeyRowForGrant[])
  if (!target) return { granted: false, reason: 'gaveho_agent_not_found' }

  const { next, changed } = appendAccountIfMissing(target.allowed_account_ids, accountId)
  if (!changed) return { granted: false, reason: 'already_granted' }

  const { error: upErr } = await db
    .from('gaveho_social_agent_keys')
    .update({ allowed_account_ids: next })
    .eq('id', target.id)
    .neq('key_prefix', CADENZA_AGENT_KEY_PREFIX)
  if (upErr) return { granted: false, reason: 'update_failed' }
  return { granted: true, reason: 'ok' }
}

export type YouTubeClaimedPost = {
  id: string
  account_id: string
  caption: string
  media_urls: string[]
  thumb_offset?: number | null
  container_id?: string | null
  container_created_at?: string | null
  youtube_options?: YouTubeOptions | null
  youtube_upload_session_uri?: string | null
  youtube_bytes_uploaded?: number | null
  youtube_upload_stall_count?: number | null
  publish_attempts?: number | null
}

const UPLOAD_TTL_MS = 23 * 60 * 60 * 1000

/** Columns cleared on terminal YouTube publish failure so retry starts a fresh session. */
export const YOUTUBE_SESSION_CLEAR = {
  youtube_upload_session_uri: null,
  youtube_bytes_uploaded: null,
  youtube_upload_stall_count: 0,
} as const

/**
 * Thrown (or marked) when YouTube already accepted the video but the local DB
 * finalize failed — outer publish catch must NOT clear the upload session.
 */
export class YouTubeUploadCompletedFinalizeError extends Error {
  readonly keepYouTubeSession = true as const
  readonly mediaId: string
  constructor(mediaId: string, cause?: unknown) {
    super(
      `YouTube upload completed (video ${mediaId}) but saving published status failed; session kept for idempotent finalize.`,
    )
    this.name = 'YouTubeUploadCompletedFinalizeError'
    this.mediaId = mediaId
    if (cause !== undefined) (this as Error & { cause?: unknown }).cause = cause
  }
}

export function isYouTubeUploadCompletedFinalizeError(e: unknown): e is YouTubeUploadCompletedFinalizeError {
  return (
    e instanceof YouTubeUploadCompletedFinalizeError ||
    (typeof e === 'object' &&
      e !== null &&
      (e as { keepYouTubeSession?: unknown }).keepYouTubeSession === true)
  )
}

/** Whether terminal publish failure should wipe the resumable session (never after a completed upload). */
export function shouldClearYouTubeSessionOnPublishFailure(
  platform: string | null | undefined,
  cause: unknown,
): boolean {
  if (platform !== 'youtube') return false
  return !isYouTubeUploadCompletedFinalizeError(cause)
}

/** Leave status=publishing so cron resumes; queryUploadOffset(complete) finalizes without re-upload. */
export function youtubeFinalizeDbFailureResult(postId: string, mediaId: string) {
  return {
    id: postId,
    status: 'publishing' as const,
    containerId: mediaId,
    message:
      'YouTube upload finished but publishing status could not be saved; the publisher cron will finalize it without re-uploading.',
  }
}

/**
 * Fresh admin/agent claim from draft|scheduled|failed: clear session + reset attempts to 1
 * so a post is never permanently dead after hitting the attempt ceiling.
 */
export const YOUTUBE_FRESH_CLAIM_RESET = {
  ...YOUTUBE_SESSION_CLEAR,
  publish_attempts: 1,
} as const

/**
 * Throws when publish_attempts exceeds the YouTube ceiling.
 * Skipped for resumes that already have a session URI — those rely on the stall counter
 * (cron increments publish_attempts on every resume even while bytes advance).
 */
export function assertYouTubeAttemptCeiling(
  publishAttempts: number | null | undefined,
  opts?: { hasUploadSession?: boolean },
) {
  if (opts?.hasUploadSession) return
  if ((publishAttempts ?? 0) > YOUTUBE_MAX_PUBLISH_ATTEMPTS) {
    throw new YouTubeApiError(
      'attempt_ceiling',
      `Se superó el límite de intentos de publicación en YouTube (${YOUTUBE_MAX_PUBLISH_ATTEMPTS}). Revisa el video y vuelve a intentarlo.`,
      0,
    )
  }
}

/** Stall counter: reset when bytes advance; otherwise increment. */
export function nextYouTubeStallCount(prevBytes: number, bytesUploaded: number, stallCount: number): number {
  return bytesUploaded > prevBytes ? 0 : stallCount + 1
}

/**
 * After an upload attempt in this invocation: bump stall only when work was attempted
 * (chunks sent or bytes moved). A budget gate that sends zero chunks must not count as a stall.
 */
export function nextYouTubeStallCountAfterInvocation(input: {
  prevBytes: number
  bytesUploaded: number
  stallCount: number
  chunksSent: number
}): number {
  if (input.chunksSent === 0 && input.bytesUploaded === input.prevBytes) return input.stallCount
  return nextYouTubeStallCount(input.prevBytes, input.bytesUploaded, input.stallCount)
}

export function assertYouTubeStallCeiling(stallCount: number) {
  if (stallCount >= YOUTUBE_MAX_STALL_CLAIMS) {
    throw new YouTubeApiError(
      'stalled_upload',
      `La subida a YouTube no avanzó en ${YOUTUBE_MAX_STALL_CLAIMS} intentos consecutivos. Reintenta la publicación.`,
      0,
    )
  }
}

/**
 * Transient mid-upload resume: never regress persisted bytes; count a stall when bytes
 * did not advance (includes queryUploadOffset failures that never refreshed the offset).
 * Throws stalled_upload once the stall ceiling is hit — do not return in_progress forever.
 */
export function resolveYouTubeTransientResumeProgress(input: {
  prevBytes: number
  localBytes: number
  persistedBytes: number | null | undefined
  stallCount: number
}): { bytesUploaded: number; stallCount: number } {
  const bytesUploaded = Math.max(input.localBytes, input.persistedBytes ?? 0)
  const stallCount = nextYouTubeStallCount(input.prevBytes, bytesUploaded, input.stallCount)
  assertYouTubeStallCeiling(stallCount)
  return { bytesUploaded, stallCount }
}

async function videoContentLength(videoUrl: string): Promise<{ size: number; contentType: string }> {
  const safeUrl = assertYouTubeSourceVideoUrl(videoUrl)
  const head = await fetch(safeUrl, { method: 'HEAD', cache: 'no-store', redirect: 'error' })
  const size = Number(head.headers.get('content-length'))
  if (!head.ok || !Number.isFinite(size) || size <= 0) {
    throw new YouTubeApiError(
      'bad_content_length',
      'No se pudo leer el tamaño del video almacenado para YouTube.',
      head.status || 0,
    )
  }
  const contentType = head.headers.get('content-type')?.startsWith('video/quicktime') ? 'video/quicktime' : 'video/mp4'
  return { size, contentType }
}

type FinalizeInput = {
  post: YouTubeClaimedPost
  token: string
  options: YouTubeOptions
  warnings: string[]
  requestedPrivacy: string
  videoId: string
  privacyStatus: string | null
}

async function finalizeYouTubeVideo(input: FinalizeInput) {
  const { post, token, options, warnings, requestedPrivacy, videoId, privacyStatus } = input
  const db = supabaseAdmin()

  // Heartbeat before playlist / DB finalization so stale recovery does not race us.
  await db
    .from('gaveho_social_posts')
    .update({ last_attempt_at: new Date().toISOString() })
    .eq('id', post.id)
    .eq('status', 'publishing')

  if (privacyStatus === 'private' && requestedPrivacy !== 'private') {
    warnings.push('YouTube forced privacyStatus=private (API project likely unverified / awaiting audit).')
  }
  warnings.push(YOUTUBE_AUDIT_NOTE)

  if (options.playlistId) {
    try {
      await addVideoToPlaylist(token, options.playlistId, videoId)
    } catch (e) {
      warnings.push(`Playlist add failed: ${e instanceof Error ? e.message.slice(0, 200) : 'unknown'}`)
    }
  }

  // Custom thumbnail is nice-to-have and often requires a verified channel; non-fatal.
  if (options.thumbnailUrl) {
    warnings.push('Custom thumbnail was requested but skipped (requires a verified YouTube channel; set manually if needed).')
  }

  const isShort =
    isLikelyYouTubeShort({
      durationSec: options.video_duration_sec,
    }) || Boolean(options.is_short)

  const permalink = isShort ? youtubeShortsPermalink(videoId) : youtubePermalink(videoId)
  const nextOptions: YouTubeOptions = {
    ...options,
    warnings,
    privacy_forced_private:
      privacyStatus === 'private' && requestedPrivacy !== 'private' ? true : options.privacy_forced_private,
    is_short: isShort || undefined,
  }

  return {
    state: 'complete' as const,
    mediaId: videoId,
    permalink,
    watchUrl: youtubePermalink(videoId),
    shortsUrl: isShort ? youtubeShortsPermalink(videoId) : null,
    youtube_options: nextOptions,
  }
}

async function persistNewYouTubeSession(
  postId: string,
  sessionUri: string,
): Promise<void> {
  const { data, error } = await supabaseAdmin()
    .from('gaveho_social_posts')
    .update({
      youtube_upload_session_uri: sessionUri,
      youtube_bytes_uploaded: 0,
      youtube_upload_stall_count: 0,
      container_id: YOUTUBE_UPLOADING_MARKER,
      container_created_at: new Date().toISOString(),
      last_attempt_at: new Date().toISOString(),
    })
    .eq('id', postId)
    .eq('status', 'publishing')
    .select('id')
  if (error) throw error
  if (!data?.length) {
    throw new YouTubeApiError(
      'session_persist_failed',
      'No se pudo guardar la sesión de subida de YouTube (el post ya no está en publishing).',
      0,
      false,
    )
  }
}

function isYouTubeSessionExpiredError(e: unknown): boolean {
  return e instanceof YouTubeApiError && e.code === 'session_expired'
}

/**
 * Publishes a claimed ('publishing') YouTube post via resumable upload.
 * Persists session URI + bytes_uploaded so the publisher cron can continue within Vercel limits.
 *
 * Token refresh, source HEAD, and session TTL live inside the try so a transient network
 * failure never clears an existing resumable session (outer publishClaimedPost would).
 */
export async function publishYouTubePost(post: YouTubeClaimedPost, waitMs: number) {
  const db = supabaseAdmin()
  assertYouTubeAttemptCeiling(post.publish_attempts, {
    hasUploadSession: Boolean(post.youtube_upload_session_uri),
  })

  const options = post.youtube_options ?? {}
  const warnings = [...(options.warnings ?? [])]
  const title = resolveYouTubeTitle(options, post.caption)
  const description = resolveYouTubeDescription(options, post.caption)
  const privacyStatus = options.privacyStatus ?? 'private'
  const tags = options.tags ?? []
  const categoryId = options.categoryId ?? YOUTUBE_DEFAULT_CATEGORY
  const madeForKids = options.madeForKids ?? false
  const budgetMs = waitMs > 0 ? waitMs : YOUTUBE_UPLOAD_BUDGET_MS
  const startedAt = Date.now()

  let sessionUri = post.youtube_upload_session_uri ?? null
  let bytesUploaded = post.youtube_bytes_uploaded ?? 0
  const prevBytes = bytesUploaded
  let stallCount = post.youtube_upload_stall_count ?? 0
  let sessionRecreated = false
  let chunksSent = 0
  let totalSize = 0

  const initSession = async (token: string, size: number, contentType: string) => {
    const uri = await initResumableUpload({
      accessToken: token,
      title,
      description,
      tags,
      privacyStatus,
      categoryId,
      madeForKids,
      contentLength: size,
      contentType,
    })
    await persistNewYouTubeSession(post.id, uri)
    return uri
  }

  const recreateOrOutcomeUnknown = async (
    token: string,
    size: number,
    contentType: string,
    expired: unknown,
    context: string,
  ) => {
    const status = expired instanceof YouTubeApiError ? expired.status : 0
    if (
      !shouldRecreateYouTubeSessionOnExpired({
        bytesUploaded,
        totalBytes: size,
      })
    ) {
      throw youtubeOutcomeUnknownError(status)
    }
    console.warn(`[youtube] session expired ${context}; recreating`, {
      postId: post.id,
      status,
      bytesUploaded,
      total: size,
      stallCount,
    })
    sessionUri = await initSession(token, size, contentType)
    bytesUploaded = 0
    stallCount = 0
    sessionRecreated = true
  }

  try {
    const { token } = await getYouTubeAccessToken(post.account_id)
    const { size, contentType } = await videoContentLength(post.media_urls[0])
    totalSize = size

    // Never start/resume upload work (or init an empty Google session) without reserve + margin.
    const remainingBeforeWork = budgetMs - (Date.now() - startedAt)
    if (remainingBeforeWork < YOUTUBE_MIN_START_BUDGET_MS) {
      if (!sessionUri) {
        throw new YouTubeApiError(
          'insufficient_upload_budget',
          'No hay tiempo suficiente en esta invocación para iniciar la subida a YouTube.',
          0,
          true,
        )
      }
      return { state: 'in_progress' as const, bytesUploaded, sessionUri }
    }

    if (sessionUri && post.container_created_at && Date.now() - new Date(post.container_created_at).getTime() > UPLOAD_TTL_MS) {
      // TTL exceeded: recreate once this invocation (same path as 404/410), unless near-complete.
      if (
        !shouldRecreateYouTubeSessionOnExpired({
          bytesUploaded,
          totalBytes: size,
        })
      ) {
        throw youtubeOutcomeUnknownError(0)
      }
      console.warn('[youtube] session TTL exceeded; recreating', {
        postId: post.id,
        bytesUploaded,
        total: size,
        stallCount,
      })
      sessionUri = await initSession(token, size, contentType)
      bytesUploaded = 0
      stallCount = 0
      sessionRecreated = true
    }

    if (!sessionUri) {
      sessionUri = await initSession(token, size, contentType)
      bytesUploaded = 0
      stallCount = 0
    } else {
      // Resume: ask YouTube how far it got — never re-init a finished session.
      let offset: QueryUploadOffsetResult | null = null
      try {
        offset = await queryUploadOffset(sessionUri, size, token)
      } catch (e) {
        if (isYouTubeSessionExpiredError(e) && !sessionRecreated) {
          await recreateOrOutcomeUnknown(token, size, contentType, e, 'on status query')
          offset = null
        } else {
          throw e
        }
      }
      if (offset) {
        if (offset.status === 'complete') {
          return finalizeYouTubeVideo({
            post,
            token,
            options,
            warnings,
            requestedPrivacy: privacyStatus,
            videoId: offset.videoId,
            privacyStatus: offset.privacyStatus,
          })
        }
        bytesUploaded = offset.bytesUploaded
        // Persist reconciled offset only; stall is decided after this invocation's upload attempt
        // so a budget gate that sends zero chunks does not count as a stall.
        await db
          .from('gaveho_social_posts')
          .update({
            youtube_bytes_uploaded: bytesUploaded,
            last_attempt_at: new Date().toISOString(),
          })
          .eq('id', post.id)
          .eq('status', 'publishing')
      }
    }

    if (bytesUploaded >= size) {
      // Offset says complete but status query did not return 200 — should not happen after queryUploadOffset.
      throw new YouTubeApiError(
        'complete_without_id',
        'La sesión de YouTube ya terminó pero no se pudo leer el id del video. Limpia la sesión e inténtalo de nuevo.',
        0,
      )
    }

    // Re-check after status query / init: do not start chunks (or count a stall) under reserve.
    const remainingBudget = budgetMs - (Date.now() - startedAt)
    if (remainingBudget < YOUTUBE_MIN_START_BUDGET_MS) {
      return { state: 'in_progress' as const, bytesUploaded, sessionUri }
    }

    let result
    try {
      result = await streamResumableUpload({
        sessionUri,
        accessToken: token,
        videoUrl: post.media_urls[0],
        totalBytes: size,
        startOffset: bytesUploaded,
        budgetMs: remainingBudget,
        contentType,
        onProgress: async (n) => {
          bytesUploaded = n
          stallCount = 0
          await db
            .from('gaveho_social_posts')
            .update({
              youtube_bytes_uploaded: n,
              youtube_upload_stall_count: 0,
              last_attempt_at: new Date().toISOString(),
            })
            .eq('id', post.id)
            .eq('status', 'publishing')
        },
      })
    } catch (e) {
      if (e instanceof YouTubeApiError && e.code === 'outcome_unknown') throw e
      if (isYouTubeSessionExpiredError(e) && !sessionRecreated) {
        await recreateOrOutcomeUnknown(token, size, contentType, e, 'mid-upload')
        const retryBudget = budgetMs - (Date.now() - startedAt)
        if (retryBudget < YOUTUBE_MIN_START_BUDGET_MS) {
          return { state: 'in_progress' as const, bytesUploaded, sessionUri }
        }
        result = await streamResumableUpload({
          sessionUri,
          accessToken: token,
          videoUrl: post.media_urls[0],
          totalBytes: size,
          startOffset: 0,
          budgetMs: retryBudget,
          contentType,
          onProgress: async (n) => {
            bytesUploaded = n
            stallCount = 0
            await db
              .from('gaveho_social_posts')
              .update({
                youtube_bytes_uploaded: n,
                youtube_upload_stall_count: 0,
                last_attempt_at: new Date().toISOString(),
              })
              .eq('id', post.id)
              .eq('status', 'publishing')
          },
        })
      } else {
        throw e
      }
    }

    chunksSent = result.chunksSent
    bytesUploaded = result.bytesUploaded
    console.info(
      `[youtube] upload post=${post.id} bytes=${prevBytes}->${bytesUploaded} chunks=${chunksSent} ms=${Date.now() - startedAt}`,
    )

    if (!result.done) {
      // Use in-invocation stallCount; budget-only zero-chunk skips must not bump stall.
      stallCount = nextYouTubeStallCountAfterInvocation({
        prevBytes,
        bytesUploaded,
        stallCount,
        chunksSent,
      })
      assertYouTubeStallCeiling(stallCount)
      await db
        .from('gaveho_social_posts')
        .update({
          youtube_bytes_uploaded: bytesUploaded,
          youtube_upload_session_uri: sessionUri,
          youtube_upload_stall_count: stallCount,
          last_attempt_at: new Date().toISOString(),
        })
        .eq('id', post.id)
        .eq('status', 'publishing')
      return { state: 'in_progress' as const, bytesUploaded, sessionUri }
    }

    return finalizeYouTubeVideo({
      post,
      token,
      options,
      warnings,
      requestedPrivacy: privacyStatus,
      videoId: result.videoId,
      privacyStatus: result.privacyStatus,
    })
  } catch (e) {
    if (isYouTubeAuthError(e)) {
      await markYouTubeNeedsReconnect(post.account_id)
      throw new YouTubeApiError(
        'invalid_grant',
        'La conexión de YouTube expiró o fue revocada. Reconecta la cuenta en /admin/social/settings.',
        401,
      )
    }
    if (isYouTubeQuotaError(e)) {
      const next: YouTubeOptions = {
        ...options,
        quota_exceeded_at: new Date().toISOString(),
        warnings: [...warnings, 'Cuota diaria de YouTube agotada (~6 uploads/día). Reintenta mañana.'],
      }
      await db
        .from('gaveho_social_posts')
        .update({ youtube_options: next })
        .eq('id', post.id)
      throw new YouTubeApiError(
        'quotaExceeded',
        'Cuota diaria de YouTube agotada. Reintenta mañana (no reintentar en bucle).',
        403,
        false,
      )
    }
    // Transient mid-upload (429/5xx/network): keep session for cron resume; stall ceiling bounds it.
    // Includes queryUploadOffset / HEAD / token-refresh transient failures when a session exists.
    const resume = youtubeResumeOnTransientError(e, sessionUri, bytesUploaded)
    if (resume) {
      const progressed = resolveYouTubeTransientResumeProgress({
        prevBytes,
        localBytes: resume.bytesUploaded,
        persistedBytes: post.youtube_bytes_uploaded,
        stallCount,
      })
      console.warn('[youtube] transient upload error; staying in_progress', {
        postId: post.id,
        code: e instanceof YouTubeApiError ? e.code : e instanceof Error ? e.name : 'unknown',
        status: e instanceof YouTubeApiError ? e.status : undefined,
        bytesUploaded: progressed.bytesUploaded,
        total: totalSize || undefined,
        stallCount: progressed.stallCount,
      })
      console.info(
        `[youtube] upload post=${post.id} bytes=${prevBytes}->${progressed.bytesUploaded} chunks=${chunksSent} ms=${Date.now() - startedAt}`,
      )
      await db
        .from('gaveho_social_posts')
        .update({
          youtube_bytes_uploaded: progressed.bytesUploaded,
          youtube_upload_session_uri: resume.sessionUri,
          youtube_upload_stall_count: progressed.stallCount,
          last_attempt_at: new Date().toISOString(),
        })
        .eq('id', post.id)
        .eq('status', 'publishing')
      return {
        state: 'in_progress' as const,
        bytesUploaded: progressed.bytesUploaded,
        sessionUri: resume.sessionUri,
      }
    }
    throw e
  }
}

/** Insights: batch statistics for published YouTube videos. Non-fatal at the orchestrator. */
export async function fetchYouTubeInsightsForPosts(
  accountId: string,
  posts: Array<{ id: string; published_media_id: string | null }>,
) {
  const { token } = await getYouTubeAccessToken(accountId)
  const ids = posts.map((p) => p.published_media_id).filter((id): id is string => Boolean(id))
  const stats = await fetchYouTubeVideoStatistics(token, ids)
  return posts.map((p) => {
    const s = p.published_media_id ? stats.get(p.published_media_id) : undefined
    return {
      postId: p.id,
      views: s?.views ?? null,
      likes: s?.likes ?? null,
      comments: s?.comments ?? null,
      ok: Boolean(s),
    }
  })
}
