// TikTok Login Kit (OAuth v2) + Content Posting API (Direct Post and Upload-to-inbox drafts). Server-only.
// Docs: https://developers.tiktok.com/doc/login-kit-web, /doc/oauth-user-access-token-management,
// /doc/content-posting-api-reference-direct-post, /doc/content-posting-api-reference-upload-video,
// /doc/content-posting-api-reference-get-video-status, /doc/content-posting-api-media-transfer-guide.
// Never log tokens: errors carry only TikTok's error code/message and log_id.

export const TIKTOK_AUTHORIZE_URL = 'https://www.tiktok.com/v2/auth/authorize/'
export const TIKTOK_TOKEN_URL = 'https://open.tiktokapis.com/v2/oauth/token/'
const API = 'https://open.tiktokapis.com/v2'
export const TIKTOK_SCOPES = ['user.info.basic', 'video.publish', 'video.upload'] as const

export const TIKTOK_PRIVACY_LEVELS = ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'FOLLOWER_OF_CREATOR', 'SELF_ONLY'] as const
export type TikTokPrivacyLevel = (typeof TIKTOK_PRIVACY_LEVELS)[number]
export const isTikTokPrivacyLevel = (v: unknown): v is TikTokPrivacyLevel => typeof v === 'string' && (TIKTOK_PRIVACY_LEVELS as readonly string[]).includes(v)

/** Unaudited TikTok apps can only post SELF_ONLY; override with TIKTOK_DEFAULT_PRIVACY_LEVEL once audited. */
export function defaultTikTokPrivacy(): TikTokPrivacyLevel {
  const v = process.env.TIKTOK_DEFAULT_PRIVACY_LEVEL
  return isTikTokPrivacyLevel(v) ? v : 'SELF_ONLY'
}

/**
 * 'draft'  = Upload to inbox (/post/publish/inbox/video/init/, scope video.upload): the video lands in the creator's
 *            TikTok inbox and the creator finishes the post in the app. Works for unaudited apps on public accounts.
 * 'direct' = Direct Post (/post/publish/video/init/, scope video.publish): posted straight away with post_info.
 *            Unaudited apps can only do this for private accounts (otherwise unaudited_client_can_only_post_to_private_accounts).
 */
export const TIKTOK_MODES = ['draft', 'direct'] as const
export type TikTokMode = (typeof TIKTOK_MODES)[number]
export const isTikTokMode = (v: unknown): v is TikTokMode => typeof v === 'string' && (TIKTOK_MODES as readonly string[]).includes(v)

/** Default delivery mode: 'draft' while the app is unaudited; set TIKTOK_DEFAULT_MODE=direct once it is audited. */
export function defaultTikTokMode(): TikTokMode {
  const v = process.env.TIKTOK_DEFAULT_MODE?.trim().toLowerCase()
  return v === 'direct' ? 'direct' : 'draft'
}

/**
 * Mode of a stored post. Rows created before the mode existed were always Direct Posts, so an in-flight one
 * (publish_id stored) resumes as direct; inbox publish_ids start with `v_inbox`.
 */
export function resolveTikTokMode(options: TikTokOptions | null | undefined, publishId?: string | null): TikTokMode {
  if (options?.mode && isTikTokMode(options.mode)) return options.mode
  if (publishId) return publishId.startsWith('v_inbox') ? 'draft' : 'direct'
  return defaultTikTokMode()
}

/** Extra fields the agent API adds to a TikTok post: the mode, where it is delivered and what to do next. */
export function tiktokAgentFields(options: TikTokOptions | null | undefined, status: string) {
  const mode: TikTokMode = options?.mode && isTikTokMode(options.mode) ? options.mode : status === 'draft' || status === 'scheduled' ? defaultTikTokMode() : 'direct'
  if (mode !== 'draft') return { tiktok_mode: mode }
  if (status === 'failed') return { tiktok_mode: mode }
  return {
    tiktok_mode: mode,
    delivery: 'inbox' as const,
    note: status === 'published' ? 'Open TikTok → inbox/notifications to finish posting.' : 'Draft mode: once delivered, open TikTok → inbox/notifications to finish posting.',
  }
}

/** Per-post TikTok settings, stored in gaveho_social_posts.tiktok_options. */
export type TikTokOptions = {
  /** Draft (upload to the creator's inbox) or direct post. Draft ignores every post_info field below. */
  mode?: TikTokMode
  /** Set when an inbox upload reached the creator's inbox (status SEND_TO_USER_INBOX). */
  delivery?: 'inbox'
  inbox_sent_at?: string
  privacy_level?: TikTokPrivacyLevel
  disable_comment?: boolean
  disable_duet?: boolean
  disable_stitch?: boolean
  is_aigc?: boolean
  brand_content_toggle?: boolean
  brand_organic_toggle?: boolean
  /** Video length (seconds), filled in server-side from the stored video; checked against max_video_post_duration_sec. */
  video_duration_sec?: number
}

const BOOL_KEYS = ['disable_comment', 'disable_duet', 'disable_stitch', 'is_aigc', 'brand_content_toggle', 'brand_organic_toggle'] as const
const camel = (k: string) => k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())

/** Accepts snake_case or camelCase keys. Returns null when absent. */
export function parseTikTokOptions(raw: unknown): { ok: true; value: TikTokOptions | null } | { ok: false; error: string } {
  if (raw == null) return { ok: true, value: null }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'tiktok must be an object.' }
  const r = raw as Record<string, unknown>
  const out: TikTokOptions = {}
  const mode = r.mode
  if (mode != null && mode !== '') {
    if (!isTikTokMode(mode)) return { ok: false, error: `tiktok.mode must be one of ${TIKTOK_MODES.join(', ')}.` }
    out.mode = mode
  }
  const privacy = r.privacy_level ?? r.privacyLevel
  if (privacy != null && privacy !== '') {
    if (!isTikTokPrivacyLevel(privacy)) return { ok: false, error: `tiktok.privacy_level must be one of ${TIKTOK_PRIVACY_LEVELS.join(', ')}.` }
    out.privacy_level = privacy
  }
  for (const key of BOOL_KEYS) {
    const v = r[key] ?? r[camel(key)]
    if (v == null) continue
    if (typeof v !== 'boolean') return { ok: false, error: `tiktok.${key} must be true or false.` }
    out[key] = v
  }
  const duration = r.video_duration_sec ?? r.videoDurationSec
  if (duration != null) {
    if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0) return { ok: false, error: 'tiktok.video_duration_sec must be a positive number.' }
    out.video_duration_sec = duration
  }
  return { ok: true, value: out }
}

export class TikTokApiError extends Error {
  constructor(readonly code: string, message: string, readonly status = 0) {
    super(`TikTok API error ${code}: ${message}`)
    this.name = 'TikTokApiError'
  }
}

type Envelope<T> = { data?: T; error?: { code?: string; message?: string; log_id?: string; logid?: string } }

async function api<T>(token: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method: init.method ?? 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=UTF-8' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    cache: 'no-store', redirect: 'error',
  })
  const json = (await res.json().catch(() => ({}))) as Envelope<T>
  const code = json.error?.code ?? (res.ok ? 'ok' : `http_${res.status}`)
  if (!res.ok || code !== 'ok') {
    const logId = json.error?.log_id ?? json.error?.logid
    throw new TikTokApiError(code, `${json.error?.message || 'Request failed'}${logId ? ` (log_id ${logId})` : ''}`, res.status)
  }
  return json.data as T
}

// ---------- OAuth ----------

export function tiktokConfig() {
  const clientKey = process.env.TIKTOK_CLIENT_KEY
  const clientSecret = process.env.TIKTOK_CLIENT_SECRET
  const site = process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/$/, '') || 'https://gaveho.com'
  const redirectUri = process.env.TIKTOK_REDIRECT_URI || `${site}/api/admin/social/tiktok/callback`
  return { clientKey, clientSecret, redirectUri, configured: Boolean(clientKey && clientSecret) }
}

export function buildAuthorizeUrl(input: { clientKey: string; redirectUri: string; state: string }) {
  const url = new URL(TIKTOK_AUTHORIZE_URL)
  url.searchParams.set('client_key', input.clientKey)
  url.searchParams.set('scope', TIKTOK_SCOPES.join(','))
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('redirect_uri', input.redirectUri)
  url.searchParams.set('state', input.state)
  // Always show the consent screen so the admin can pick which TikTok account to connect.
  url.searchParams.set('disable_auto_auth', '1')
  return url.toString()
}

export type TikTokTokens = {
  accessToken: string
  refreshToken: string
  openId: string
  scope: string
  expiresAt: string
  refreshExpiresAt: string | null
}

type TokenResponse = {
  access_token?: string
  refresh_token?: string
  open_id?: string
  scope?: string
  expires_in?: number
  refresh_expires_in?: number
  error?: string
  error_description?: string
  log_id?: string
}

async function tokenRequest(params: Record<string, string>): Promise<TikTokTokens> {
  const { clientKey, clientSecret } = tiktokConfig()
  if (!clientKey || !clientSecret) throw new Error('TIKTOK_CLIENT_KEY / TIKTOK_CLIENT_SECRET are not configured.')
  const res = await fetch(TIKTOK_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Cache-Control': 'no-cache' },
    body: new URLSearchParams({ client_key: clientKey, client_secret: clientSecret, ...params }),
    cache: 'no-store', redirect: 'error',
  })
  const data = (await res.json().catch(() => ({}))) as TokenResponse
  if (!res.ok || data.error || !data.access_token || !data.refresh_token || !data.open_id) {
    throw new TikTokApiError(data.error ?? `http_${res.status}`, data.error_description || 'Token request failed', res.status)
  }
  const now = Date.now()
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    openId: data.open_id,
    scope: data.scope ?? '',
    expiresAt: new Date(now + (data.expires_in ?? 7200) * 1000).toISOString(),
    refreshExpiresAt: data.refresh_expires_in ? new Date(now + data.refresh_expires_in * 1000).toISOString() : null,
  }
}

export const exchangeTikTokCode = (code: string, redirectUri: string) =>
  tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri })

/** TikTok rotates refresh tokens: always store the returned refresh token. */
export const refreshTikTokToken = (refreshToken: string) => tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken })

export async function fetchTikTokUser(token: string) {
  const data = await api<{ user?: { open_id?: string; display_name?: string; avatar_url?: string } }>(
    token,
    '/user/info/?fields=open_id,display_name,avatar_url',
    { method: 'GET' }
  )
  return { openId: data.user?.open_id ?? null, displayName: data.user?.display_name ?? null }
}

// ---------- Content Posting (Direct Post) ----------

export type CreatorInfo = {
  creator_username?: string
  creator_nickname?: string
  privacy_level_options: TikTokPrivacyLevel[]
  comment_disabled?: boolean
  duet_disabled?: boolean
  stitch_disabled?: boolean
  max_video_post_duration_sec?: number
}

export async function queryCreatorInfo(token: string): Promise<CreatorInfo> {
  const data = await api<CreatorInfo>(token, '/post/publish/creator_info/query/')
  return { ...data, privacy_level_options: (data?.privacy_level_options ?? []).filter(isTikTokPrivacyLevel) }
}

/** Builds post_info honoring creator_info (privacy must be one of the creator's options; creator-disabled interactions stay disabled). */
export function buildPostInfo(input: { caption: string; options: TikTokOptions | null; creator: CreatorInfo; coverTimestampMs?: number | null }) {
  const o = input.options ?? {}
  const privacy = o.privacy_level ?? defaultTikTokPrivacy()
  if (!input.creator.privacy_level_options.includes(privacy)) {
    throw new TikTokApiError(
      'privacy_level_option_mismatch',
      `privacy_level ${privacy} is not available for this creator (allowed: ${input.creator.privacy_level_options.join(', ') || 'none'}). Unaudited apps can only post SELF_ONLY.`
    )
  }
  const max = input.creator.max_video_post_duration_sec
  if (max && o.video_duration_sec && o.video_duration_sec > max + 0.5) {
    throw new TikTokApiError('duration_too_long', `The video is ${Math.round(o.video_duration_sec)} s; this TikTok account can post up to ${max} s.`)
  }
  if (o.brand_content_toggle && privacy === 'SELF_ONLY') {
    throw new TikTokApiError('invalid_param', 'Branded content (brand_content_toggle) cannot be posted with privacy_level SELF_ONLY.')
  }
  return {
    title: input.caption,
    privacy_level: privacy,
    disable_comment: Boolean(o.disable_comment || input.creator.comment_disabled),
    disable_duet: Boolean(o.disable_duet || input.creator.duet_disabled),
    disable_stitch: Boolean(o.disable_stitch || input.creator.stitch_disabled),
    brand_content_toggle: Boolean(o.brand_content_toggle),
    brand_organic_toggle: Boolean(o.brand_organic_toggle),
    is_aigc: Boolean(o.is_aigc),
    ...(input.coverTimestampMs != null ? { video_cover_timestamp_ms: input.coverTimestampMs } : {}),
  }
}

// TikTok media transfer rules (content-posting-api-media-transfer-guide):
// total_chunk_count = floor(video_size / chunk_size); every chunk is 5–64 MB except the last one, which absorbs
// the remainder (up to 128 MB); videos < 5 MB go up whole; 1–1000 chunks. A single chunk must have chunk_size == video_size.
export const TIKTOK_MIN_CHUNK = 5 * 1024 * 1024
export const TIKTOK_MAX_CHUNK = 64 * 1024 * 1024
export const TIKTOK_MAX_FINAL_CHUNK = 128 * 1024 * 1024
export const TIKTOK_MAX_CHUNKS = 1000
const CHUNK = 10 * 1024 * 1024

/**
 * FILE_UPLOAD chunk plan: 10 MiB chunks, the last chunk absorbs the remainder. When that gives a single chunk
 * (size < 20 MiB) the whole file is one chunk, so chunk_size == video_size.
 */
export function chunkPlan(size: number, chunkSize = CHUNK) {
  if (!Number.isFinite(size) || size <= 0) throw new Error('Video is empty.')
  if (chunkSize < TIKTOK_MIN_CHUNK || chunkSize > TIKTOK_MAX_CHUNK) throw new Error('TikTok chunk size must be between 5 MB and 64 MB.')
  let chunk = chunkSize
  // Very large files: grow the chunk (up to 64 MB) so the count stays within 1000.
  if (Math.floor(size / chunk) > TIKTOK_MAX_CHUNKS) chunk = Math.min(Math.ceil(size / TIKTOK_MAX_CHUNKS), TIKTOK_MAX_CHUNK)
  const count = Math.floor(size / chunk)
  if (count > TIKTOK_MAX_CHUNKS) throw new Error('Video is too large for a TikTok upload.')
  if (size < TIKTOK_MIN_CHUNK || (count <= 1 && size <= TIKTOK_MAX_CHUNK)) return { chunkSize: size, totalChunkCount: 1 }
  // Only reachable with a custom chunkSize > 32 MB: videos over 64 MB must be split.
  if (count <= 1) return { chunkSize: Math.floor(size / 2), totalChunkCount: 2 }
  return { chunkSize: chunk, totalChunkCount: count }
}

export function chunkRanges(size: number, plan: { chunkSize: number; totalChunkCount: number }) {
  const ranges: { start: number; end: number }[] = []
  for (let i = 0; i < plan.totalChunkCount; i++) {
    const start = i * plan.chunkSize
    const end = i === plan.totalChunkCount - 1 ? size - 1 : start + plan.chunkSize - 1
    ranges.push({ start, end })
  }
  return ranges
}

type InitResult = { publish_id: string; upload_url?: string }

export type TikTokTransfer = 'PULL_FROM_URL' | 'FILE_UPLOAD'

/** TIKTOK_UPLOAD_MODE: 'pull' (PULL_FROM_URL only), 'file' (FILE_UPLOAD only) or 'auto' (default: pull, fall back to file upload when the URL prefix is not verified). */
export function tiktokUploadMode(): 'pull' | 'file' | 'auto' {
  const v = process.env.TIKTOK_UPLOAD_MODE
  return v === 'pull' || v === 'file' ? v : 'auto'
}

/** Init endpoints: Direct Post vs. Upload to inbox (draft). The inbox body has no post_info. */
const INIT_PATH: Record<TikTokMode, string> = { direct: '/post/publish/video/init/', draft: '/post/publish/inbox/video/init/' }
const initBody = (mode: TikTokMode, postInfo: object | undefined, sourceInfo: object) =>
  mode === 'draft' ? { source_info: sourceInfo } : { post_info: postInfo, source_info: sourceInfo }

async function initFileUpload(token: string, mode: TikTokMode, postInfo: object | undefined, videoUrl: string) {
  const head = await fetch(videoUrl, { method: 'HEAD', cache: 'no-store', redirect: 'error' })
  const size = Number(head.headers.get('content-length'))
  if (!head.ok || !Number.isFinite(size) || size <= 0) throw new Error('Could not read the stored video size for TikTok upload.')
  const contentType = head.headers.get('content-type')?.startsWith('video/quicktime') ? 'video/quicktime' : 'video/mp4'
  const plan = chunkPlan(size)
  const init = await api<InitResult>(token, INIT_PATH[mode], {
    body: initBody(mode, postInfo, { source: 'FILE_UPLOAD', video_size: size, chunk_size: plan.chunkSize, total_chunk_count: plan.totalChunkCount }),
  })
  if (!init.upload_url) throw new Error('TikTok did not return an upload_url.')
  for (const { start, end } of chunkRanges(size, plan)) {
    const part = await fetch(videoUrl, { headers: { Range: `bytes=${start}-${end}` }, cache: 'no-store', redirect: 'error' })
    if (part.status !== 206 && !(part.status === 200 && start === 0 && end === size - 1)) throw new Error('Could not read the stored video for TikTok upload.')
    const bytes = new Uint8Array(await part.arrayBuffer())
    if (bytes.byteLength !== end - start + 1) throw new Error('Stored video changed while uploading to TikTok.')
    const put = await fetch(init.upload_url, {
      method: 'PUT',
      headers: { 'Content-Type': contentType, 'Content-Length': String(bytes.byteLength), 'Content-Range': `bytes ${start}-${end}/${size}` },
      body: bytes,
      cache: 'no-store', redirect: 'error',
    })
    if (put.status !== 206 && put.status !== 201 && put.status !== 200) throw new Error(`TikTok video upload failed (HTTP ${put.status}).`)
  }
  return init.publish_id
}

/**
 * Starts a Direct Post (mode 'direct', needs postInfo) or an inbox upload (mode 'draft', no post_info).
 * Returns TikTok's publish_id (track with fetchPublishStatus). PULL_FROM_URL falls back to FILE_UPLOAD on url_ownership_unverified.
 */
export async function initVideoPost(input: { token: string; videoUrl: string; mode?: TikTokMode; postInfo?: object }): Promise<{ publishId: string; transfer: TikTokTransfer }> {
  const mode = input.mode ?? 'direct'
  const upload = tiktokUploadMode()
  if (upload !== 'file') {
    try {
      const init = await api<InitResult>(input.token, INIT_PATH[mode], {
        body: initBody(mode, input.postInfo, { source: 'PULL_FROM_URL', video_url: input.videoUrl }),
      })
      return { publishId: init.publish_id, transfer: 'PULL_FROM_URL' }
    } catch (e) {
      if (upload === 'pull' || !(e instanceof TikTokApiError) || e.code !== 'url_ownership_unverified') throw e
    }
  }
  return { publishId: await initFileUpload(input.token, mode, input.postInfo, input.videoUrl), transfer: 'FILE_UPLOAD' }
}

export type PublishStatus = { status: string; failReason: string | null; postIds: string[] }

export async function fetchPublishStatus(token: string, publishId: string): Promise<PublishStatus> {
  const data = await api<{ status?: string; fail_reason?: string; publicaly_available_post_id?: (string | number)[] }>(token, '/post/publish/status/fetch/', {
    body: { publish_id: publishId },
  })
  return { status: data?.status ?? 'UNKNOWN', failReason: data?.fail_reason ?? null, postIds: (data?.publicaly_available_post_id ?? []).map(String) }
}

export type PublishOutcome = 'complete' | 'failed' | 'pending'

/**
 * Maps a TikTok status to an outcome. Direct Post: PUBLISH_COMPLETE. Inbox upload: SEND_TO_USER_INBOX (the video is
 * waiting in the creator's inbox) — PUBLISH_COMPLETE also counts (the creator already posted it from the inbox).
 * Everything else (PROCESSING_DOWNLOAD / PROCESSING_UPLOAD / unknown) keeps polling.
 */
export function classifyPublishStatus(status: string, mode: TikTokMode): PublishOutcome {
  if (status === 'FAILED') return 'failed'
  if (status === 'PUBLISH_COMPLETE') return 'complete'
  if (mode === 'draft' && status === 'SEND_TO_USER_INBOX') return 'complete'
  return 'pending'
}

/** Polls until the post is complete (see classifyPublishStatus) / FAILED, or the budget runs out ('in_progress'). Status fetch is limited to 30 req/min per token. */
export async function waitForTikTokPublish(token: string, publishId: string, budgetMs: number, intervalMs = 5000, mode: TikTokMode = 'direct') {
  const deadline = Date.now() + budgetMs
  for (;;) {
    let s: PublishStatus
    try {
      s = await fetchPublishStatus(token, publishId)
    } catch (e) {
      // Rate limits, 5xx and network errors are not a verdict on the post: keep the publish_id and poll later.
      if (isTransientTikTokError(e)) return { state: 'in_progress' as const, postIds: [] }
      throw e
    }
    const outcome = classifyPublishStatus(s.status, mode)
    if (outcome === 'complete') return { state: 'complete' as const, postIds: s.postIds, status: s.status }
    if (outcome === 'failed') throw new TikTokApiError(s.failReason ?? 'failed', mode === 'draft' ? 'TikTok could not deliver the video to the inbox.' : 'TikTok could not publish the video.')
    if (Date.now() + intervalMs > deadline) return { state: 'in_progress' as const, postIds: [] }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

/** 429 / 5xx / network failures (anything that is not a TikTok API answer). */
export function isTransientTikTokError(e: unknown) {
  if (!(e instanceof TikTokApiError)) return true
  return e.status === 429 || e.status >= 500 || e.code === 'rate_limit_exceeded' || e.code === 'internal_error'
}

export const tiktokPermalink = (username: string | null, postId: string) =>
  `https://www.tiktok.com/@${username ? encodeURIComponent(username) : '_'}/video/${encodeURIComponent(postId)}`
