// YouTube Data API v3 via plain fetch (OAuth + resumable upload). Server-only.
// Docs: https://developers.google.com/youtube/v3/guides/using_resumable_upload_protocol
// Never log tokens: errors carry only Google error codes/messages.
import { assertPublicHttpsUrl, SafeFetchError } from './safe-fetch'

/** httpOnly CSRF cookie for the YouTube OAuth connect/callback pair. */
export const YOUTUBE_STATE_COOKIE = 'gaveho_youtube_oauth_state'

export const GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
export const YOUTUBE_API = 'https://www.googleapis.com/youtube/v3'
export const YOUTUBE_UPLOAD_API = 'https://www.googleapis.com/upload/youtube/v3'

export const YOUTUBE_SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
] as const

export const YOUTUBE_PRIVACY = ['private', 'unlisted', 'public'] as const
export type YouTubePrivacyStatus = (typeof YOUTUBE_PRIVACY)[number]
export const isYouTubePrivacy = (v: unknown): v is YouTubePrivacyStatus =>
  typeof v === 'string' && (YOUTUBE_PRIVACY as readonly string[]).includes(v)

/** Opaque marker in container_id while a resumable upload is in progress (safe to return to agents). */
export const YOUTUBE_UPLOADING_MARKER = 'youtube:uploading'

/** Resumable chunk size: multiple of 256 KiB; 8 MiB balances Vercel time vs round-trips. */
export const YOUTUBE_CHUNK_SIZE = 8 * 1024 * 1024
export const YOUTUBE_CHUNK_MULTIPLE = 256 * 1024

export const YOUTUBE_TITLE_MAX = 100
export const YOUTUBE_DESCRIPTION_MAX = 5000
export const YOUTUBE_TAGS_TOTAL_MAX = 500
export const YOUTUBE_DEFAULT_CATEGORY = '28' // Science & Technology
/** Fail the post when claim/publish attempts exceed this (publisher increments on each claim). */
export const YOUTUBE_MAX_PUBLISH_ATTEMPTS = 30
/** Fail when youtube_bytes_uploaded does not advance across this many consecutive resume claims. */
export const YOUTUBE_MAX_STALL_CLAIMS = 3
export const YOUTUBE_AUDIT_NOTE =
  'Until Google audits the YouTube API project, uploads are locked to private regardless of privacyStatus.'

/** Per-post YouTube settings stored in gaveho_social_posts.youtube_options. */
export type YouTubeOptions = {
  title?: string
  description?: string
  tags?: string[]
  privacyStatus?: YouTubePrivacyStatus
  playlistId?: string
  categoryId?: string
  madeForKids?: boolean
  thumbnailUrl?: string
  /** Server-recorded non-fatal notes (playlist/thumbnail/privacy forced private). */
  warnings?: string[]
  /** Set when Google forced private (unverified API project). */
  privacy_forced_private?: boolean
  /** Video length (seconds), filled server-side when known. */
  video_duration_sec?: number
  /** Vertical + ≤60s → Shorts-eligible (nice-to-have). */
  is_short?: boolean
  /** Quota exceeded at this ISO time — do not hot-loop. */
  quota_exceeded_at?: string
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
const ANGLE = /[<>]/

export function youtubeConfig() {
  const clientId = process.env.GOOGLE_YOUTUBE_CLIENT_ID?.trim() || ''
  const clientSecret = process.env.GOOGLE_YOUTUBE_CLIENT_SECRET?.trim() || ''
  const site =
    process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/$/, '') ||
    (process.env.NODE_ENV === 'production' ? 'https://www.gaveho.com' : 'http://localhost:3000')
  const redirectUri = process.env.GOOGLE_YOUTUBE_REDIRECT_URI || `${site}/api/admin/youtube/callback`
  return { clientId, clientSecret, redirectUri, site, configured: Boolean(clientId && clientSecret) }
}

export function buildYouTubeAuthorizeUrl(input: { clientId: string; redirectUri: string; state: string }) {
  const url = new URL(GOOGLE_AUTHORIZE_URL)
  url.searchParams.set('client_id', input.clientId)
  url.searchParams.set('redirect_uri', input.redirectUri)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('scope', YOUTUBE_SCOPES.join(' '))
  url.searchParams.set('access_type', 'offline')
  url.searchParams.set('prompt', 'consent')
  url.searchParams.set('include_granted_scopes', 'false')
  url.searchParams.set('state', input.state)
  return url.toString()
}

export type YouTubeTokens = {
  accessToken: string
  refreshToken: string | null
  expiresAt: string
  scope: string
  tokenType: string
}

type TokenResponse = {
  access_token?: string
  refresh_token?: string
  expires_in?: number
  scope?: string
  token_type?: string
  error?: string
  error_description?: string
}

export class YouTubeApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 0,
    readonly retryable = false,
  ) {
    super(`YouTube API error ${code}: ${message}`)
    this.name = 'YouTubeApiError'
  }
}

async function tokenRequest(params: Record<string, string>): Promise<YouTubeTokens> {
  const { clientId, clientSecret } = youtubeConfig()
  if (!clientId || !clientSecret) {
    throw new Error('Falta configurar GOOGLE_YOUTUBE_CLIENT_ID / GOOGLE_YOUTUBE_CLIENT_SECRET en Vercel')
  }
  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...params }),
    cache: 'no-store',
    redirect: 'error',
  })
  const data = (await res.json().catch(() => ({}))) as TokenResponse
  if (!res.ok || data.error || !data.access_token) {
    const code = data.error ?? `http_${res.status}`
    // invalid_grant means reconnect — never retryable (would hot-loop).
    throw new YouTubeApiError(code, data.error_description || 'Token request failed', res.status, false)
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? null,
    expiresAt: new Date(Date.now() + (data.expires_in ?? 3600) * 1000).toISOString(),
    scope: data.scope ?? '',
    tokenType: data.token_type ?? 'Bearer',
  }
}

export const exchangeYouTubeCode = (code: string, redirectUri: string) =>
  tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri })

export const refreshYouTubeAccessToken = (refreshToken: string) =>
  tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken })

export type YouTubeChannel = {
  channelId: string
  title: string
  thumbnailUrl: string | null
}

type ChannelsList = {
  items?: Array<{
    id?: string
    snippet?: { title?: string; thumbnails?: { default?: { url?: string }; medium?: { url?: string } } }
  }>
  error?: { code?: number; message?: string; errors?: Array<{ reason?: string; message?: string }> }
}

export async function fetchMyYouTubeChannel(accessToken: string): Promise<YouTubeChannel> {
  const url = new URL(`${YOUTUBE_API}/channels`)
  url.searchParams.set('part', 'snippet')
  url.searchParams.set('mine', 'true')
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: 'no-store',
    redirect: 'error',
  })
  const data = (await res.json().catch(() => ({}))) as ChannelsList
  if (!res.ok) throw mapGoogleError(res.status, data.error)
  const item = data.items?.[0]
  if (!item?.id) throw new YouTubeApiError('no_channel', 'No YouTube channel found for this Google account.')
  return {
    channelId: item.id,
    title: item.snippet?.title?.trim() || 'YouTube',
    thumbnailUrl: item.snippet?.thumbnails?.medium?.url ?? item.snippet?.thumbnails?.default?.url ?? null,
  }
}

function mapGoogleError(
  status: number,
  error: ChannelsList['error'] | { error?: string; error_description?: string } | undefined,
): YouTubeApiError {
  const reason =
    (error && 'errors' in error && error.errors?.[0]?.reason) ||
    (error && 'message' in error && typeof error.message === 'string' ? error.message : undefined) ||
    `http_${status}`
  const message =
    (error && 'errors' in error && error.errors?.[0]?.message) ||
    (error && 'message' in error && typeof error.message === 'string' ? error.message : undefined) ||
    (error && 'error_description' in error ? String(error.error_description) : undefined) ||
    'YouTube request failed'
  if (reason === 'quotaExceeded' || reason === 'dailyLimitExceeded') {
    // Not retryable: hot-looping burns the next day's quota window. Retry tomorrow manually.
    return new YouTubeApiError('quotaExceeded', 'Cuota diaria de YouTube agotada. Reintenta mañana.', status, false)
  }
  if (status === 401 || reason === 'authError' || reason === 'invalid_grant') {
    return new YouTubeApiError('invalid_grant', 'La conexión de YouTube expiró o fue revocada. Reconecta la cuenta.', status)
  }
  return new YouTubeApiError(String(reason).slice(0, 80), message.slice(0, 500), status)
}

/** Reject control chars and < > (YouTube title/description/tag rules). */
export function assertYouTubeText(field: string, value: string, max: number): string {
  const trimmed = value.trim()
  if (!trimmed) throw new Error(`${field} is required.`)
  if (trimmed.length > max) throw new Error(`${field} must be ≤ ${max} characters.`)
  if (CONTROL_CHARS.test(trimmed)) throw new Error(`${field} must not contain control characters.`)
  if (ANGLE.test(trimmed)) throw new Error(`${field} must not contain < or >.`)
  return trimmed
}

export function parseYouTubeOptions(
  raw: unknown,
  captionFallback = '',
): { ok: true; value: YouTubeOptions | null } | { ok: false; error: string } {
  if (raw == null) return { ok: true, value: null }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'youtube must be an object.' }
  const r = raw as Record<string, unknown>
  const out: YouTubeOptions = {}

  const titleRaw = r.title
  if (titleRaw != null && titleRaw !== '') {
    if (typeof titleRaw !== 'string') return { ok: false, error: 'youtube.title must be a string.' }
    try {
      out.title = assertYouTubeText('youtube.title', titleRaw, YOUTUBE_TITLE_MAX)
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Invalid youtube.title.' }
    }
  }

  const descRaw = r.description
  if (descRaw != null && descRaw !== '') {
    if (typeof descRaw !== 'string') return { ok: false, error: 'youtube.description must be a string.' }
    try {
      out.description = assertYouTubeText('youtube.description', descRaw, YOUTUBE_DESCRIPTION_MAX)
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Invalid youtube.description.' }
    }
  }

  const privacy = r.privacyStatus ?? r.privacy_status
  if (privacy != null && privacy !== '') {
    if (!isYouTubePrivacy(privacy)) {
      return { ok: false, error: `youtube.privacyStatus must be one of ${YOUTUBE_PRIVACY.join(', ')}.` }
    }
    out.privacyStatus = privacy
  }

  const tagsRaw = r.tags
  if (tagsRaw != null) {
    if (!Array.isArray(tagsRaw) || tagsRaw.some((t) => typeof t !== 'string')) {
      return { ok: false, error: 'youtube.tags must be an array of strings.' }
    }
    const tags: string[] = []
    for (const t of tagsRaw) {
      const tag = t.trim()
      if (!tag) continue
      if (CONTROL_CHARS.test(tag) || ANGLE.test(tag)) {
        return { ok: false, error: 'youtube.tags must not contain control characters or < >.' }
      }
      tags.push(tag)
    }
    // YouTube counts the comma-joined length (tags.join(',').length ≤ 500).
    if (tags.join(',').length > YOUTUBE_TAGS_TOTAL_MAX) {
      return { ok: false, error: `youtube.tags total length must be ≤ ${YOUTUBE_TAGS_TOTAL_MAX} characters.` }
    }
    out.tags = tags
  }

  const playlistId = r.playlistId ?? r.playlist_id
  if (playlistId != null && playlistId !== '') {
    if (typeof playlistId !== 'string' || !/^[\w-]{10,64}$/.test(playlistId)) {
      return { ok: false, error: 'youtube.playlistId is invalid.' }
    }
    out.playlistId = playlistId
  }

  const categoryId = r.categoryId ?? r.category_id
  if (categoryId != null && categoryId !== '') {
    if (typeof categoryId !== 'string' || !/^\d{1,3}$/.test(categoryId)) {
      return { ok: false, error: 'youtube.categoryId must be a numeric category id string.' }
    }
    out.categoryId = categoryId
  }

  const madeForKids = r.madeForKids ?? r.made_for_kids ?? r.selfDeclaredMadeForKids
  if (madeForKids != null) {
    if (typeof madeForKids !== 'boolean') return { ok: false, error: 'youtube.madeForKids must be true or false.' }
    out.madeForKids = madeForKids
  }

  const thumb = r.thumbnailUrl ?? r.thumbnail_url
  if (thumb != null && thumb !== '') {
    if (typeof thumb !== 'string') return { ok: false, error: 'youtube.thumbnailUrl must be an https URL.' }
    try {
      out.thumbnailUrl = assertPublicHttpsUrl(thumb, 'youtube.thumbnailUrl')
    } catch (e) {
      const msg = e instanceof SafeFetchError ? e.message : 'youtube.thumbnailUrl must be a public https URL.'
      return { ok: false, error: msg }
    }
  }

  const duration = r.video_duration_sec ?? r.videoDurationSec
  if (duration != null) {
    if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0) {
      return { ok: false, error: 'youtube.video_duration_sec must be a positive number.' }
    }
    out.video_duration_sec = duration
  }

  // Title required for publish: fall back to caption first line when the client omitted title.
  if (!out.title) {
    const line = captionFallback.split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? ''
    if (line) {
      try {
        out.title = assertYouTubeText('youtube.title', line.slice(0, YOUTUBE_TITLE_MAX), YOUTUBE_TITLE_MAX)
      } catch {
        return { ok: false, error: 'youtube.title is required (or provide a caption whose first line is a valid title).' }
      }
    }
  }

  return { ok: true, value: out }
}

/** Resolve title for upload: options.title or caption first line. */
export function resolveYouTubeTitle(options: YouTubeOptions | null | undefined, caption: string): string {
  if (options?.title) return options.title
  const line = caption.split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? ''
  return assertYouTubeText('youtube.title', line.slice(0, YOUTUBE_TITLE_MAX) || 'Untitled', YOUTUBE_TITLE_MAX)
}

/** Resolve description: options.description or caption; empty allowed; same text rules as assertYouTubeText. */
export function resolveYouTubeDescription(options: YouTubeOptions | null | undefined, caption: string): string {
  if (options?.description != null) return options.description
  const raw = caption.trim()
  if (!raw) return ''
  return assertYouTubeText('youtube.description', raw.slice(0, YOUTUBE_DESCRIPTION_MAX), YOUTUBE_DESCRIPTION_MAX)
}

export function youtubeAgentFields(options: YouTubeOptions | null | undefined, status: string) {
  const privacy = options?.privacyStatus ?? 'private'
  const base: Record<string, unknown> = {
    youtube_privacy: privacy,
    note: YOUTUBE_AUDIT_NOTE,
  }
  if (options?.warnings?.length) base.warnings = options.warnings
  if (options?.privacy_forced_private) base.privacy_forced_private = true
  if (options?.is_short && status === 'published') base.shorts = true
  return base
}

export const youtubePermalink = (videoId: string) => `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`
export const youtubeShortsPermalink = (videoId: string) => `https://www.youtube.com/shorts/${encodeURIComponent(videoId)}`

export function isLikelyYouTubeShort(opts: { durationSec?: number | null; width?: number | null; height?: number | null }) {
  const dur = opts.durationSec
  if (dur == null || !(dur > 0) || dur > 60) return false
  if (opts.width && opts.height && opts.height > opts.width) return true
  // Duration alone ≤60s is a weak signal; only mark Short when vertical is known.
  return false
}

// ---------- Resumable upload ----------

export type ResumableInitInput = {
  accessToken: string
  title: string
  description: string
  tags: string[]
  privacyStatus: YouTubePrivacyStatus
  categoryId: string
  madeForKids: boolean
  contentLength: number
  contentType?: string
}

type GoogleErrorBody = {
  error?: {
    code?: number
    message?: string
    errors?: Array<{ reason?: string; message?: string; domain?: string }>
  }
}

export async function initResumableUpload(input: ResumableInitInput): Promise<string> {
  const url = new URL(`${YOUTUBE_UPLOAD_API}/videos`)
  url.searchParams.set('uploadType', 'resumable')
  url.searchParams.set('part', 'snippet,status')
  const body = {
    snippet: {
      title: input.title,
      description: input.description,
      tags: input.tags,
      categoryId: input.categoryId,
    },
    status: {
      privacyStatus: input.privacyStatus,
      selfDeclaredMadeForKids: input.madeForKids,
    },
  }
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${input.accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Length': String(input.contentLength),
      'X-Upload-Content-Type': input.contentType || 'video/mp4',
    },
    body: JSON.stringify(body),
    cache: 'no-store',
    redirect: 'error',
  })
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as GoogleErrorBody
    throw mapGoogleError(res.status, err.error)
  }
  const location = res.headers.get('location')
  if (!location) throw new YouTubeApiError('no_upload_uri', 'YouTube did not return an upload session URI.')
  return assertYouTubeUploadSessionUri(location)
}

export type QueryUploadOffsetResult =
  | { status: 'incomplete'; bytesUploaded: number }
  | { status: 'complete'; videoId: string; privacyStatus: string | null }

function parseCompletedUploadBody(json: { id?: string; status?: { privacyStatus?: string } }): {
  videoId: string
  privacyStatus: string | null
} {
  if (!json.id || typeof json.id !== 'string') {
    throw new YouTubeApiError(
      'complete_without_id',
      'La sesión de YouTube ya terminó pero no se pudo leer el id del video. Limpia la sesión e inténtalo de nuevo.',
      200,
    )
  }
  return { videoId: json.id, privacyStatus: json.status?.privacyStatus ?? null }
}

/**
 * Resumable session URIs must be https on Google's upload hosts (SSRF guard).
 * Accepts www.googleapis.com and *.googleapis.com only.
 */
export function assertYouTubeUploadSessionUri(rawUri: string): string {
  let url: URL
  try {
    url = new URL(rawUri)
  } catch {
    throw new YouTubeApiError('bad_session_uri', 'URI de sesión de YouTube inválida.', 0)
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new YouTubeApiError('bad_session_uri', 'La URI de sesión de YouTube debe ser https.', 0)
  }
  const host = url.hostname.toLowerCase()
  const ok = host === 'www.googleapis.com' || host === 'googleapis.com' || host.endsWith('.googleapis.com')
  if (!ok) {
    throw new YouTubeApiError(
      'bad_session_uri',
      'La URI de sesión de YouTube debe apuntar a *.googleapis.com.',
      0,
    )
  }
  return url.href
}

/**
 * Query how many bytes YouTube already has (PUT with Content-Range bytes star/total).
 * 308 → incomplete offset; 200/201 → session already finished (parsed video id).
 * Never re-init a finished session — caller must finalize as success.
 */
export async function queryUploadOffset(
  sessionUri: string,
  totalBytes: number,
  accessToken: string,
): Promise<QueryUploadOffsetResult> {
  const safeUri = assertYouTubeUploadSessionUri(sessionUri)
  const res = await fetch(safeUri, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Length': '0',
      'Content-Range': `bytes */${totalBytes}`,
    },
    cache: 'no-store',
    redirect: 'error',
  })
  if (res.status === 308) {
    const range = res.headers.get('range') // bytes=0-N
    const m = /bytes=0-(\d+)/.exec(range ?? '')
    return { status: 'incomplete', bytesUploaded: m ? Number(m[1]) + 1 : 0 }
  }
  if (res.status === 200 || res.status === 201) {
    const json = (await res.json().catch(() => ({}))) as { id?: string; status?: { privacyStatus?: string } }
    const parsed = parseCompletedUploadBody(json)
    return { status: 'complete', videoId: parsed.videoId, privacyStatus: parsed.privacyStatus }
  }
  if (res.status === 404 || res.status === 410) {
    throw new YouTubeApiError(
      'session_expired',
      'La sesión de subida de YouTube expiró o ya no existe. Reintenta la publicación.',
      res.status,
    )
  }
  const err = (await res.json().catch(() => ({}))) as GoogleErrorBody
  throw mapGoogleError(res.status, err.error)
}

export type UploadChunkResult =
  | { done: false; nextOffset: number }
  | { done: true; videoId: string; privacyStatus: string | null }

export async function uploadResumableChunk(input: {
  sessionUri: string
  accessToken: string
  bytes: Uint8Array
  start: number
  total: number
  /** Same content type as resumable init (X-Upload-Content-Type). */
  contentType?: string
}): Promise<UploadChunkResult> {
  const end = input.start + input.bytes.byteLength - 1
  const safeUri = assertYouTubeUploadSessionUri(input.sessionUri)
  const res = await fetch(safeUri, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${input.accessToken}`,
      'Content-Length': String(input.bytes.byteLength),
      'Content-Range': `bytes ${input.start}-${end}/${input.total}`,
      'Content-Type': input.contentType || 'video/mp4',
    },
    body: Buffer.from(input.bytes),
    cache: 'no-store',
    redirect: 'error',
  })
  if (res.status === 308) {
    const range = res.headers.get('range')
    const m = /bytes=0-(\d+)/.exec(range ?? '')
    const next = m ? Number(m[1]) + 1 : end + 1
    return { done: false, nextOffset: next }
  }
  if (res.status === 200 || res.status === 201) {
    const json = (await res.json().catch(() => ({}))) as {
      id?: string
      status?: { privacyStatus?: string }
    }
    if (!json.id) throw new YouTubeApiError('no_video_id', 'YouTube upload finished without a video id.')
    return { done: true, videoId: json.id, privacyStatus: json.status?.privacyStatus ?? null }
  }
  const err = (await res.json().catch(() => ({}))) as GoogleErrorBody
  throw mapGoogleError(res.status, err.error)
}

/**
 * Defense in depth for source video HEAD/Range fetches: public https + gaveho-social
 * storage prefix (create path already enforces the prefix via parseCreatePost).
 */
export function assertYouTubeSourceVideoUrl(rawUrl: string): string {
  const href = assertPublicHttpsUrl(rawUrl, 'YouTube video')
  const base = process.env.NEXT_PUBLIC_SUPABASE_URL?.replace(/\/$/, '') ?? ''
  const prefix = base ? `${base}/storage/v1/object/public/gaveho-social/` : ''
  if (!prefix || !href.startsWith(prefix)) {
    throw new SafeFetchError('YouTube video URLs must be public https URLs under the gaveho-social storage bucket.')
  }
  return href
}

/**
 * Stream a source video URL to YouTube in YOUTUBE_CHUNK_SIZE chunks without buffering the whole file.
 * Persists progress via onProgress. Stops when budgetMs elapses (caller resumes later).
 */
export async function streamResumableUpload(input: {
  sessionUri: string
  accessToken: string
  videoUrl: string
  totalBytes: number
  startOffset: number
  budgetMs: number
  chunkSize?: number
  /** Same content type as resumable init (passed through to each chunk PUT). */
  contentType?: string
  /** Fetch a byte range from the source (default: Range header against videoUrl). */
  fetchRange?: (start: number, end: number) => Promise<Uint8Array>
  onProgress?: (bytesUploaded: number) => Promise<void>
}): Promise<UploadChunkResult & { bytesUploaded: number }> {
  const chunkSize = input.chunkSize ?? YOUTUBE_CHUNK_SIZE
  if (chunkSize % YOUTUBE_CHUNK_MULTIPLE !== 0) {
    throw new Error('YouTube chunk size must be a multiple of 256 KiB.')
  }
  const safeUri = assertYouTubeUploadSessionUri(input.sessionUri)
  const safeVideoUrl = input.fetchRange ? input.videoUrl : assertYouTubeSourceVideoUrl(input.videoUrl)
  const deadline = Date.now() + input.budgetMs
  let offset = input.startOffset
  const fetchRange =
    input.fetchRange ??
    (async (start, end) => {
      const part = await fetch(safeVideoUrl, {
        headers: { Range: `bytes=${start}-${end}` },
        cache: 'no-store',
        redirect: 'error',
      })
      if (part.status !== 206 && !(part.status === 200 && start === 0 && end === input.totalBytes - 1)) {
        throw new Error('Could not read the stored video for YouTube upload.')
      }
      const bytes = new Uint8Array(await part.arrayBuffer())
      if (bytes.byteLength !== end - start + 1) throw new Error('Stored video changed while uploading to YouTube.')
      return bytes
    })

  while (offset < input.totalBytes) {
    if (Date.now() >= deadline) return { done: false, nextOffset: offset, bytesUploaded: offset }
    const end = Math.min(offset + chunkSize, input.totalBytes) - 1
    const bytes = await fetchRange(offset, end)
    const result = await uploadResumableChunk({
      sessionUri: safeUri,
      accessToken: input.accessToken,
      bytes,
      start: offset,
      total: input.totalBytes,
      contentType: input.contentType,
    })
    if (result.done) return { ...result, bytesUploaded: input.totalBytes }
    offset = result.nextOffset
    await input.onProgress?.(offset)
  }
  // Should have returned done:true from the last chunk.
  throw new YouTubeApiError('upload_incomplete', 'YouTube upload ended without a video id.')
}

export async function addVideoToPlaylist(accessToken: string, playlistId: string, videoId: string) {
  const res = await fetch(`${YOUTUBE_API}/playlistItems?part=snippet`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      snippet: {
        playlistId,
        resourceId: { kind: 'youtube#video', videoId },
      },
    }),
    cache: 'no-store',
    redirect: 'error',
  })
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as GoogleErrorBody
    throw mapGoogleError(res.status, err.error)
  }
}

/** Batch videos.list statistics (≤50 ids). 1 quota unit. */
export async function fetchYouTubeVideoStatistics(
  accessToken: string,
  videoIds: string[],
): Promise<Map<string, { views: number; likes: number; comments: number }>> {
  const out = new Map<string, { views: number; likes: number; comments: number }>()
  if (!videoIds.length) return out
  for (let i = 0; i < videoIds.length; i += 50) {
    const batch = videoIds.slice(i, i + 50)
    const url = new URL(`${YOUTUBE_API}/videos`)
    url.searchParams.set('part', 'statistics')
    url.searchParams.set('id', batch.join(','))
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: 'no-store',
      redirect: 'error',
    })
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as GoogleErrorBody
      throw mapGoogleError(res.status, err.error)
    }
    const data = (await res.json()) as {
      items?: Array<{
        id?: string
        statistics?: { viewCount?: string; likeCount?: string; commentCount?: string }
      }>
    }
    for (const item of data.items ?? []) {
      if (!item.id) continue
      out.set(item.id, {
        views: Number(item.statistics?.viewCount ?? 0) || 0,
        likes: Number(item.statistics?.likeCount ?? 0) || 0,
        comments: Number(item.statistics?.commentCount ?? 0) || 0,
      })
    }
  }
  return out
}

/** HTTP statuses that should keep a resumable upload session for cron resume. */
const YOUTUBE_TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504])

/**
 * Network/fetch/timeout only — not every unknown Error (those are programming bugs → fail).
 * Matches TypeError('fetch failed'), AbortError, TimeoutError, ECONN*, and nested `cause`.
 */
function isNetworkishYouTubeError(e: unknown): boolean {
  if (!(e instanceof Error)) return false
  if (e.name === 'AbortError' || e.name === 'TimeoutError') return true
  if (e instanceof TypeError) return true
  const code = (e as NodeJS.ErrnoException).code
  if (typeof code === 'string' && (code.startsWith('ECONN') || code === 'ETIMEDOUT' || code === 'ENOTFOUND')) {
    return true
  }
  const cause = (e as { cause?: unknown }).cause
  if (cause && cause !== e) return isNetworkishYouTubeError(cause)
  return false
}

/**
 * Transient = cron should resume (keep session). Covers 408/429/5xx and network/fetch/timeout
 * errors. Never quotaExceeded, auth (invalid_grant / 401), or unknown programming errors.
 */
export function isTransientYouTubeError(e: unknown) {
  if (!(e instanceof YouTubeApiError)) return isNetworkishYouTubeError(e)
  if (e.code === 'quotaExceeded' || e.code === 'invalid_grant' || e.status === 401) return false
  return YOUTUBE_TRANSIENT_STATUSES.has(e.status) || e.status >= 500 || e.retryable
}

/**
 * Mid-upload catch decision: keep sessionUri so the publisher cron can resume.
 * Call after auth/quota handling. Returns null when the error should fail the post.
 */
export function youtubeResumeOnTransientError(
  e: unknown,
  sessionUri: string | null | undefined,
  bytesUploaded: number,
): { state: 'in_progress'; bytesUploaded: number; sessionUri: string } | null {
  if (!sessionUri || !isTransientYouTubeError(e)) return null
  return { state: 'in_progress', bytesUploaded, sessionUri }
}

export function isYouTubeAuthError(e: unknown) {
  if (!(e instanceof YouTubeApiError)) return false
  return e.code === 'invalid_grant' || e.status === 401
}

export function isYouTubeQuotaError(e: unknown) {
  return e instanceof YouTubeApiError && e.code === 'quotaExceeded'
}
