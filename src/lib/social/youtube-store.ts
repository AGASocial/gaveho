import { supabaseAdmin } from '@/lib/supabase'
import { decryptToken, encryptToken } from './crypto'
import {
  addVideoToPlaylist,
  fetchYouTubeVideoStatistics,
  initResumableUpload,
  isLikelyYouTubeShort,
  isYouTubeAuthError,
  isYouTubeQuotaError,
  queryUploadOffset,
  refreshYouTubeAccessToken,
  resolveYouTubeTitle,
  streamResumableUpload,
  YOUTUBE_AUDIT_NOTE,
  YOUTUBE_DEFAULT_CATEGORY,
  YOUTUBE_UPLOADING_MARKER,
  youtubePermalink,
  youtubeShortsPermalink,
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
export const GAVEHO_AGENT_KEY_NAME = 'GAVEHO Agent'
export const CADENZA_AGENT_KEY_PREFIX = 'gsk_yWgxPEHj'

export function youtubeTokenColumns(tokens: YouTubeTokens, keepRefresh?: string | null) {
  const refresh = tokens.refreshToken ?? keepRefresh ?? null
  return {
    access_token_encrypted: encryptToken(tokens.accessToken),
    ...(refresh ? { refresh_token_encrypted: encryptToken(refresh) } : {}),
    token_expires_at: tokens.expiresAt,
    token_scope: tokens.scope,
    token_refreshed_at: new Date().toISOString(),
    needs_reconnect: false,
  }
}

async function loadYouTubeAccount(accountId: string) {
  const { data, error } = await supabaseAdmin()
    .from('gaveho_social_accounts')
    .select(
      'id,platform,username,label,is_active,needs_reconnect,access_token_encrypted,refresh_token_encrypted,token_expires_at',
    )
    .eq('id', accountId)
    .maybeSingle<YouTubeAccountRow>()
  if (error || !data) throw new Error('Social account not found.')
  if (data.platform !== 'youtube') throw new Error('Not a YouTube account.')
  return data
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const isFresh = (row: YouTubeAccountRow) =>
  Boolean(row.token_expires_at && new Date(row.token_expires_at).getTime() - Date.now() > REFRESH_SKEW_MS)
const current = (row: YouTubeAccountRow) => ({
  token: decryptToken(row.access_token_encrypted),
  expiresAt: row.token_expires_at!,
  username: row.username,
})

export async function markYouTubeNeedsReconnect(accountId: string) {
  await supabaseAdmin()
    .from('gaveho_social_accounts')
    .update({ needs_reconnect: true })
    .eq('id', accountId)
    .eq('platform', 'youtube')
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
      if (again.refresh_token_encrypted !== row.refresh_token_encrypted && isFresh(again)) return current(again)
    }
    throw new Error('Timed out waiting for a concurrent YouTube token refresh.')
  }
  try {
    const latest = await loadYouTubeAccount(accountId)
    if (latest.refresh_token_encrypted !== row.refresh_token_encrypted && isFresh(latest)) return current(latest)
    const plainRefresh = decryptToken(latest.refresh_token_encrypted!)
    let tokens: YouTubeTokens
    try {
      tokens = await refreshYouTubeAccessToken(plainRefresh)
    } catch (e) {
      if (isYouTubeAuthError(e)) await markYouTubeNeedsReconnect(accountId)
      throw new Error(
        `YouTube token refresh failed (reconnect the account if this persists): ${e instanceof Error ? e.message : 'unknown error'}`,
      )
    }
    const { data, error } = await db
      .from('gaveho_social_accounts')
      .update({ ...youtubeTokenColumns(tokens, plainRefresh), token_refresh_locked_until: null })
      .eq('id', accountId)
      .eq('refresh_token_encrypted', latest.refresh_token_encrypted!)
      .select('id')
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
 * Only the GAVEHO Agent key (by prefix or name). Never Cadenza. Legacy env key is not in this table.
 */
export function selectGavehoAgentKeyForYouTubeGrant(
  keys: AgentKeyRowForGrant[],
): AgentKeyRowForGrant | null {
  const target =
    keys.find((k) => k.key_prefix === GAVEHO_AGENT_KEY_PREFIX) ??
    keys.find(
      (k) => typeof k.name === 'string' && k.name.trim().toLowerCase() === GAVEHO_AGENT_KEY_NAME.toLowerCase(),
    ) ??
    null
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
}

const UPLOAD_TTL_MS = 23 * 60 * 60 * 1000

async function videoContentLength(videoUrl: string): Promise<{ size: number; contentType: string }> {
  const head = await fetch(videoUrl, { method: 'HEAD', cache: 'no-store', redirect: 'error' })
  const size = Number(head.headers.get('content-length'))
  if (!head.ok || !Number.isFinite(size) || size <= 0) {
    throw new Error('Could not read the stored video size for YouTube upload.')
  }
  const contentType = head.headers.get('content-type')?.startsWith('video/quicktime') ? 'video/quicktime' : 'video/mp4'
  return { size, contentType }
}

/**
 * Publishes a claimed ('publishing') YouTube post via resumable upload.
 * Persists session URI + bytes_uploaded so the publisher cron can continue within Vercel limits.
 */
export async function publishYouTubePost(post: YouTubeClaimedPost, waitMs: number) {
  const db = supabaseAdmin()
  const { token } = await getYouTubeAccessToken(post.account_id)
  const options = post.youtube_options ?? {}
  const warnings = [...(options.warnings ?? [])]
  const title = resolveYouTubeTitle(options, post.caption)
  const description = options.description ?? post.caption
  const privacyStatus = options.privacyStatus ?? 'private'
  const tags = options.tags ?? []
  const categoryId = options.categoryId ?? YOUTUBE_DEFAULT_CATEGORY
  const madeForKids = options.madeForKids ?? false

  let sessionUri = post.youtube_upload_session_uri ?? null
  let bytesUploaded = post.youtube_bytes_uploaded ?? 0
  const { size, contentType } = await videoContentLength(post.media_urls[0])

  if (sessionUri && post.container_created_at && Date.now() - new Date(post.container_created_at).getTime() > UPLOAD_TTL_MS) {
    throw new Error('YouTube did not finish the upload within 23 h. Retry to upload again.')
  }

  try {
    if (!sessionUri) {
      sessionUri = await initResumableUpload({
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
      const { error } = await db
        .from('gaveho_social_posts')
        .update({
          youtube_upload_session_uri: sessionUri,
          youtube_bytes_uploaded: 0,
          container_id: YOUTUBE_UPLOADING_MARKER,
          container_created_at: new Date().toISOString(),
          last_attempt_at: new Date().toISOString(),
        })
        .eq('id', post.id)
        .eq('status', 'publishing')
      if (error) throw error
    } else {
      // Resume: ask YouTube how far it got.
      bytesUploaded = await queryUploadOffset(sessionUri, size, token)
      if (bytesUploaded < size) {
        await db
          .from('gaveho_social_posts')
          .update({ youtube_bytes_uploaded: bytesUploaded, last_attempt_at: new Date().toISOString() })
          .eq('id', post.id)
          .eq('status', 'publishing')
      }
    }

    if (bytesUploaded >= size) {
      // Session already complete from a prior attempt — rare; re-init would create a duplicate.
      throw new Error('YouTube upload session is complete but no video id was stored; retry the post.')
    }

    const result = await streamResumableUpload({
      sessionUri,
      accessToken: token,
      videoUrl: post.media_urls[0],
      totalBytes: size,
      startOffset: bytesUploaded,
      budgetMs: waitMs,
      onProgress: async (n) => {
        await db
          .from('gaveho_social_posts')
          .update({ youtube_bytes_uploaded: n, last_attempt_at: new Date().toISOString() })
          .eq('id', post.id)
          .eq('status', 'publishing')
      },
    })

    if (!result.done) {
      return { state: 'in_progress' as const, bytesUploaded: result.bytesUploaded, sessionUri }
    }

    const videoId = result.videoId
    if (result.privacyStatus === 'private' && privacyStatus !== 'private') {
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

    const isShort = isLikelyYouTubeShort({
      durationSec: options.video_duration_sec,
      // Dimensions not always known at publish; is_short set earlier when ingest had them.
    }) || Boolean(options.is_short)

    const permalink = isShort ? youtubeShortsPermalink(videoId) : youtubePermalink(videoId)
    const nextOptions: YouTubeOptions = {
      ...options,
      warnings,
      privacy_forced_private: result.privacyStatus === 'private' && privacyStatus !== 'private' ? true : options.privacy_forced_private,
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
        true,
      )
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
