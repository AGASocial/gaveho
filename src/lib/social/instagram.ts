// Instagram Graph API. Server-only.
// Every call takes the per-account access token and API host: GAVEHO supports multiple
// accounts, each added by pasting a token that belongs either to the Instagram API with
// Instagram Login (graph.instagram.com, tokens usually start with "IG") or with
// Facebook Login (graph.facebook.com, tokens usually start with "EA").

const GRAPH_VERSION = process.env.META_GRAPH_API_VERSION || process.env.INSTAGRAM_GRAPH_API_VERSION || 'v23.0'
export type ApiHost = 'instagram' | 'facebook'
const graphBase = (host: ApiHost) => `https://graph.${host}.com/${GRAPH_VERSION}`
type MetaError = {
  error?: { message?: string; code?: number; error_subcode?: number }
  error_message?: string
}

export class MetaApiError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly subcode?: number,
  ) {
    super(`Meta API error ${code}: ${message}`)
    this.name = 'MetaApiError'
  }
}

async function parse<T>(response: Response): Promise<T> {
  const data = (await response.json().catch(() => ({}))) as T & MetaError
  if (!response.ok) {
    throw new MetaApiError(
      data.error?.code ?? response.status,
      data.error?.message ?? data.error_message ?? 'Request failed',
      data.error?.error_subcode,
    )
  }
  return data
}

/** Long-lived tokens (≥24h old, not expired) can be refreshed for another 60 days. */
export async function refreshLongLivedToken(accessToken: string) {
  const url = new URL('https://graph.instagram.com/refresh_access_token')
  url.searchParams.set('grant_type', 'ig_refresh_token')
  url.searchParams.set('access_token', accessToken)
  const data = await parse<{ access_token: string; expires_in: number }>(await fetch(url, { cache: 'no-store' }))
  return { accessToken: data.access_token, expiresAt: new Date(Date.now() + data.expires_in * 1000).toISOString() }
}

type Api = { token: string; host: ApiHost }

async function metaRequest<T>(api: Api, path: string, body?: URLSearchParams) {
  const { token } = api
  const response = await fetch(`${graphBase(api.host)}/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
    body,
    cache: 'no-store',
  })
  return parse<T>(response)
}

export type ResolvedIgAccount = { host: ApiHost; igUserId: string; username: string | null }

async function resolveViaInstagram(token: string): Promise<ResolvedIgAccount[]> {
  const me = await metaRequest<{ user_id?: string | number; id?: string; username?: string }>(
    { token, host: 'instagram' },
    'me?fields=user_id,username,profile_picture_url,account_type'
  )
  const igUserId = String(me.user_id ?? me.id ?? '')
  if (!igUserId) throw new Error('Token did not return an Instagram user id.')
  return [{ host: 'instagram', igUserId, username: me.username ?? null }]
}

type IgRef = { id: string; username?: string }

async function igProfile(api: Api, igUserId: string): Promise<ResolvedIgAccount> {
  const ig = await metaRequest<{ id: string; username?: string }>(api, `${encodeURIComponent(igUserId)}?fields=id,username,profile_picture_url`)
  return { host: 'facebook', igUserId: String(ig.id), username: ig.username ?? null }
}

async function resolveViaFacebook(token: string, igUserIdHint?: string): Promise<ResolvedIgAccount[]> {
  const api: Api = { token, host: 'facebook' }
  if (igUserIdHint) return [await igProfile(api, igUserIdHint)]

  const found: IgRef[] = []
  // 1. User tokens with Pages: IG accounts linked to each Page.
  const pages = await metaRequest<{ data?: { instagram_business_account?: IgRef }[] }>(
    api,
    'me/accounts?fields=instagram_business_account{id,username,profile_picture_url}&limit=100'
  ).catch(() => null)
  for (const p of pages?.data ?? []) if (p.instagram_business_account) found.push(p.instagram_business_account)

  // 2. Page access tokens: "me" is the Page itself.
  if (!found.length) {
    const page = await metaRequest<{ instagram_business_account?: IgRef }>(api, 'me?fields=instagram_business_account{id,username,profile_picture_url}').catch(() => null)
    if (page?.instagram_business_account) found.push(page.instagram_business_account)
  }

  // 3. System user tokens (Unified login setup, no Page): IG ids are the granular scope targets.
  if (!found.length) {
    const url = `debug_token?input_token=${encodeURIComponent(token)}&access_token=${encodeURIComponent(token)}`
    const debug = await metaRequest<{ data?: { granular_scopes?: { scope: string; target_ids?: string[] }[] } }>(api, url).catch(() => null)
    const ids = new Set<string>()
    for (const g of debug?.data?.granular_scopes ?? []) {
      if (g.scope === 'instagram_basic' || g.scope === 'instagram_content_publish') g.target_ids?.forEach((id) => ids.add(String(id)))
    }
    for (const id of ids) found.push({ id })
  }

  // 4. Last resort: IG accounts owned by the system user's business portfolio(s).
  if (!found.length) {
    const businesses = await metaRequest<{ data?: { id: string }[] }>(api, 'me/businesses?fields=id&limit=25').catch(() => null)
    for (const b of businesses?.data ?? []) {
      const owned = await metaRequest<{ data?: IgRef[] }>(api, `${b.id}/owned_instagram_accounts?fields=id,username&limit=100`).catch(() => null)
      found.push(...(owned?.data ?? []))
    }
  }

  if (!found.length) {
    throw new Error('No se encontró una cuenta de Instagram para este token de Facebook. Escribe el Instagram account ID manualmente.')
  }
  const unique = [...new Map(found.map((a) => [String(a.id), a])).values()]
  const resolved: ResolvedIgAccount[] = []
  for (const a of unique) {
    // Also confirms the token can actually read the IG account.
    resolved.push(a.username ? { host: 'facebook', igUserId: String(a.id), username: a.username } : await igProfile(api, String(a.id)))
  }
  return resolved
}

/** Validates a pasted token and returns the Instagram account(s) it can publish to. */
export async function resolveTokenAccounts(token: string, igUserIdHint?: string): Promise<ResolvedIgAccount[]> {
  const viaFacebook = (t: string) => resolveViaFacebook(t, igUserIdHint)
  const viaInstagram = async (t: string) => {
    const accounts = await resolveViaInstagram(t)
    if (igUserIdHint && accounts[0].igUserId !== igUserIdHint) throw new Error('El Instagram account ID no coincide con el token.')
    return accounts
  }
  const order = token.startsWith('EA') ? [viaFacebook, viaInstagram] : [viaInstagram, viaFacebook]
  let firstError: unknown
  for (const attempt of order) {
    try {
      return await attempt(token)
    } catch (err) {
      firstError ??= err
    }
  }
  // Report the error from the host the token most likely belongs to.
  throw firstError instanceof Error ? firstError : new Error('Token validation failed.')
}

async function waitForContainer(token: Api, containerId: string) {
  for (let attempt = 0; attempt < 15; attempt++) {
    const c = await metaRequest<{ status_code?: string; status?: string }>(token, `${containerId}?fields=status_code,status`)
    if (c.status_code === 'FINISHED' || c.status_code === 'PUBLISHED') return
    if (c.status_code === 'ERROR' || c.status_code === 'EXPIRED') {
      throw new Error(`Meta media container ${c.status_code}: ${c.status ?? 'Processing failed'}`)
    }
    await new Promise((r) => setTimeout(r, 1500))
  }
  throw new Error('Meta media container timed out while processing.')
}

export async function publishContainer(token: Api, igUserId: string, containerId: string) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await metaRequest<{ id: string }>(token, `${igUserId}/media_publish`, new URLSearchParams({ creation_id: containerId }))
    } catch (error) {
      // 9007 = media not ready yet
      if (!(error instanceof MetaApiError) || error.code !== 9007 || attempt === 4) throw error
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)))
    }
  }
  throw new Error('Instagram publishing retry limit reached.')
}

/** Publishes a single image or a carousel (2–10 images). */
export async function publishInstagramMedia(input: { token: string; host: ApiHost; igUserId: string; imageUrls: string[]; caption: string }) {
  const { igUserId, imageUrls, caption } = input
  const token: Api = { token: input.token, host: input.host }
  let containerId: string
  if (imageUrls.length === 1) {
    containerId = (await metaRequest<{ id: string }>(token, `${igUserId}/media`, new URLSearchParams({ image_url: imageUrls[0], caption }))).id
  } else {
    const children: string[] = []
    for (const imageUrl of imageUrls) {
      const child = await metaRequest<{ id: string }>(token, `${igUserId}/media`, new URLSearchParams({ image_url: imageUrl, is_carousel_item: 'true' }))
      await waitForContainer(token, child.id)
      children.push(child.id)
    }
    containerId = (
      await metaRequest<{ id: string }>(token, `${igUserId}/media`, new URLSearchParams({ media_type: 'CAROUSEL', children: children.join(','), caption }))
    ).id
  }
  await waitForContainer(token, containerId)
  const published = await publishContainer(token, igUserId, containerId)
  const media = await metaRequest<{ id: string; permalink?: string }>(token, `${published.id}?fields=id,permalink`).catch(() => ({ id: published.id, permalink: undefined }))
  return { mediaId: published.id, permalink: media.permalink ?? null }
}

// ── Reels ────────────────────────────────────────────────────────────────────
// Video processing at Meta can take minutes, so reels are published in steps:
// create container → poll status_code within a time budget → media_publish.
// If processing outlasts the budget, the caller keeps the post in 'publishing'
// with its container_id and the cron resumes polling later.

export type ReelContainerInput = { videoUrl: string; caption: string; coverUrl?: string | null; thumbOffset?: number | null; shareToFeed: boolean }

/** Same params on graph.facebook.com and graph.instagram.com. */
export async function createReelContainer(input: { token: string; host: ApiHost; igUserId: string } & ReelContainerInput) {
  const params = new URLSearchParams({
    media_type: 'REELS',
    video_url: input.videoUrl,
    caption: input.caption,
    share_to_feed: String(input.shareToFeed),
  })
  if (input.coverUrl) params.set('cover_url', input.coverUrl)
  else if (input.thumbOffset != null) params.set('thumb_offset', String(input.thumbOffset))
  const { id } = await metaRequest<{ id: string }>({ token: input.token, host: input.host }, `${input.igUserId}/media`, params)
  return id
}

export type ContainerPollState = 'finished' | 'published' | 'in_progress'

/** Meta transient / rate-limit codes. Anything else from Graph is treated as a client error. */
const TRANSIENT_META_CODES = new Set([1, 2, 4, 17, 32, 613, 80004, 9007])

/** True when Graph/network failed without a definitive Meta client error. */
export function isTransientGraphFailure(cause: unknown): boolean {
  if (!(cause instanceof MetaApiError)) return true
  if (TRANSIENT_META_CODES.has(cause.code)) return true
  return cause.code === 429 || cause.code >= 500
}

/** True for Meta 4xx-style errors that will not succeed on retry (token, permission, invalid param). */
export function isDefinitiveMetaClientError(cause: unknown): boolean {
  return cause instanceof MetaApiError && !isTransientGraphFailure(cause)
}

/** True when waitFor* reported a container Meta marked ERROR or EXPIRED. */
export function isDefinitiveContainerProcessingError(cause: unknown): boolean {
  const raw = cause instanceof Error ? cause.message : String(cause ?? '')
  return /\((ERROR|EXPIRED)\b/.test(raw)
}

/** True when the 23 h TTL path confirmed the container is no longer usable. */
export function isInstagramContainerExpiredError(cause: unknown): boolean {
  const raw = cause instanceof Error ? cause.message : String(cause ?? '')
  return /media container expired/i.test(raw)
}

async function pollContainerStatus(api: { token: string; host: ApiHost }, containerId: string) {
  try {
    return await metaRequest<{ status_code?: string; status?: string }>(api, `${containerId}?fields=status_code,status`)
  } catch (cause) {
    // Resume must not fail the row on a blip: media_publish may already have succeeded.
    if (isDefinitiveMetaClientError(cause)) throw cause
    return null
  }
}

/** Polls a container until FINISHED, PUBLISHED, or the budget runs out. Throws on ERROR/EXPIRED. */
export async function waitForReelContainer(api: { token: string; host: ApiHost }, containerId: string, budgetMs: number, intervalMs = 5000) {
  const deadline = Date.now() + budgetMs
  for (;;) {
    const c = await pollContainerStatus(api, containerId)
    if (!c) {
      if (Date.now() + intervalMs > deadline) return 'in_progress' as const
      await new Promise((r) => setTimeout(r, intervalMs))
      continue
    }
    if (c.status_code === 'PUBLISHED') return 'published' as const
    if (c.status_code === 'FINISHED') return 'finished' as const
    if (c.status_code === 'ERROR' || c.status_code === 'EXPIRED') {
      throw new Error(`Instagram could not process the video (${c.status_code}${c.status ? `: ${c.status}` : ''}). Check codec (H.264/HEVC + AAC), 3 s–15 min, ≤ 300 MB.`)
    }
    if (Date.now() + intervalMs > deadline) return 'in_progress' as const
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

export async function readContainerStatusCode(api: { token: string; host: ApiHost }, containerId: string) {
  const c = await metaRequest<{ status_code?: string }>(api, `${containerId}?fields=status_code`)
  return c.status_code
}

type IgMediaRef = { id?: string; permalink?: string; timestamp?: string; media_product_type?: string }
type IgMediaPage = { data?: IgMediaRef[]; paging?: { next?: string; cursors?: { after?: string } } }

const PUBLISH_LOOKUP_SKEW_MS = 5 * 60_000
const PUBLISH_LOOKUP_PAGE_SIZE = 25
const PUBLISH_LOOKUP_MAX_PAGES = 8

function mediaTimestampMs(item: IgMediaRef) {
  return item.timestamp ? new Date(item.timestamp).getTime() : NaN
}

/**
 * Lookup of media already published from a container.
 * Paginates until the publish window is exhausted (bounded). Attaches an id only when exactly
 * one unambiguous candidate exists. Never falls back to the unfiltered account list — a wrong
 * id would point insights/permalinks at another post.
 */
export async function resolvePublishedMediaFromAccount(
  api: { token: string; host: ApiHost },
  igUserId: string,
  kind: 'story' | 'reel',
  containerCreatedAt?: string | null,
): Promise<{ mediaId: string; permalink: string | null } | null> {
  const fields = 'id,permalink,timestamp,media_product_type'
  const edge = kind === 'story' ? 'stories' : 'media'
  const createdMs = containerCreatedAt ? new Date(containerCreatedAt).getTime() : NaN
  const windowStart = Number.isNaN(createdMs) ? NaN : createdMs - PUBLISH_LOOKUP_SKEW_MS
  const items: IgMediaRef[] = []
  let after: string | undefined
  let exhaustedWindow = false
  for (let page = 0; page < PUBLISH_LOOKUP_MAX_PAGES; page++) {
    const params = new URLSearchParams({ fields, limit: String(PUBLISH_LOOKUP_PAGE_SIZE) })
    if (after) params.set('after', after)
    const data = await metaRequest<IgMediaPage>(
      api,
      `${encodeURIComponent(igUserId)}/${edge}?${params.toString()}`,
    ).catch(() => null)
    if (!data) return null
    const batch = (data.data ?? []).filter((m) => m.id)
    items.push(...batch)
    const oldest = batch.length ? mediaTimestampMs(batch[batch.length - 1]) : NaN
    if (!Number.isNaN(windowStart) && !Number.isNaN(oldest) && oldest < windowStart) {
      exhaustedWindow = true
      break
    }
    const nextAfter = data.paging?.cursors?.after
    // Graph says the last page has no `next`. Instagram sometimes only returns `after`;
    // a short page without `next` is treated as the end so a leftover cursor cannot hide later items
    // and a leftover cursor on the last page cannot force an unbounded extra fetch.
    const hasMore = Boolean(data.paging?.next) || (Boolean(nextAfter) && batch.length >= PUBLISH_LOOKUP_PAGE_SIZE)
    if (!hasMore || !nextAfter || nextAfter === after) {
      exhaustedWindow = true
      break
    }
    after = nextAfter
  }
  if (!exhaustedWindow) return null
  if (!items.length) return null
  const candidates = items.filter((m) => {
    if (kind === 'reel' && m.media_product_type !== 'REELS') return false
    if (Number.isNaN(createdMs)) return true
    const t = mediaTimestampMs(m)
    if (Number.isNaN(t)) return false
    return t + PUBLISH_LOOKUP_SKEW_MS >= createdMs
  })
  if (candidates.length !== 1 || !candidates[0]?.id) return null
  return { mediaId: candidates[0].id, permalink: candidates[0].permalink ?? null }
}

async function readPublishedMedia(
  api: { token: string; host: ApiHost },
  mediaId: string,
  fallbackPermalink: string | null,
): Promise<{ mediaId: string; permalink: string | null }> {
  const media = await metaRequest<{ id: string; permalink?: string }>(
    api,
    `${encodeURIComponent(mediaId)}?fields=id,permalink`,
  ).catch(() => ({ id: mediaId, permalink: fallbackPermalink ?? undefined }))
  return { mediaId: media.id || mediaId, permalink: media.permalink ?? fallbackPermalink }
}

/** Finalize a container Meta already marked PUBLISHED. Never calls media_publish. */
export async function finalizeAlreadyPublishedContainer(input: {
  token: string
  host: ApiHost
  igUserId: string
  containerId: string
  kind: 'story' | 'reel'
  containerCreatedAt?: string | null
  publishedMediaId?: string | null
  publishedPermalink?: string | null
}): Promise<{ mediaId: string; permalink: string | null }> {
  const api = { token: input.token, host: input.host }
  if (input.publishedMediaId) {
    return readPublishedMedia(api, input.publishedMediaId, input.publishedPermalink ?? null)
  }
  const resolved = await resolvePublishedMediaFromAccount(api, input.igUserId, input.kind, input.containerCreatedAt).catch(() => null)
  if (!resolved) return { mediaId: '', permalink: null }
  return readPublishedMedia(api, resolved.mediaId, resolved.permalink)
}

export async function publishReelContainer(input: { token: string; host: ApiHost; igUserId: string; containerId: string }) {
  const api: Api = { token: input.token, host: input.host }
  const published = await publishContainer(api, input.igUserId, input.containerId)
  const media = await metaRequest<{ id: string; permalink?: string }>(api, `${published.id}?fields=id,permalink`).catch(() => ({ id: published.id, permalink: undefined }))
  return { mediaId: published.id, permalink: media.permalink ?? null }
}

// ── Stories ──────────────────────────────────────────────────────────────────
// Photo and video stories use media_type=STORIES. Captions are ignored by Meta
// and are never sent. Video stories poll status_code like Reels.

export type StoryContainerInput = { imageUrl?: string | null; videoUrl?: string | null }

const VIDEO_URL_RE = /\.(mp4|mov)(?:$|[?#])/i

/** True when a stored media URL looks like a video story (MP4/MOV). */
export function isStoryVideoUrl(url: string | null | undefined): boolean {
  return typeof url === 'string' && VIDEO_URL_RE.test(url)
}

/** Same params on graph.facebook.com and graph.instagram.com. Caption is never sent. */
export async function createStoryContainer(input: { token: string; host: ApiHost; igUserId: string } & StoryContainerInput) {
  const videoUrl = input.videoUrl?.trim() || null
  const imageUrl = input.imageUrl?.trim() || null
  if ((videoUrl && imageUrl) || (!videoUrl && !imageUrl)) {
    throw new Error('A story needs either an image_url or a video_url.')
  }
  const params = new URLSearchParams({ media_type: 'STORIES' })
  if (videoUrl) params.set('video_url', videoUrl)
  else params.set('image_url', imageUrl!)
  const { id } = await metaRequest<{ id: string }>({ token: input.token, host: input.host }, `${input.igUserId}/media`, params)
  return id
}

/** Polls a story container until FINISHED or the budget runs out. Throws on ERROR/EXPIRED. */
export async function waitForStoryContainer(
  api: { token: string; host: ApiHost },
  containerId: string,
  budgetMs: number,
  intervalMs = 5000,
  video = false,
) {
  const deadline = Date.now() + budgetMs
  for (;;) {
    const c = await pollContainerStatus(api, containerId)
    if (!c) {
      if (Date.now() + intervalMs > deadline) return 'in_progress' as const
      await new Promise((r) => setTimeout(r, intervalMs))
      continue
    }
    if (c.status_code === 'PUBLISHED') return 'published' as const
    if (c.status_code === 'FINISHED') return 'finished' as const
    if (c.status_code === 'ERROR' || c.status_code === 'EXPIRED') {
      const hint = video
        ? ' Check codec (H.264/HEVC + AAC), 3–60 s, ≤ 100 MB, MP4 or MOV.'
        : ' Check that the image is a public JPEG.'
      throw new Error(`Instagram could not process the story (${c.status_code}${c.status ? `: ${c.status}` : ''}).${hint}`)
    }
    if (Date.now() + intervalMs > deadline) return 'in_progress' as const
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

export async function publishStoryContainer(input: { token: string; host: ApiHost; igUserId: string; containerId: string }) {
  return publishReelContainer(input)
}

const STORY_ACCOUNT_HINT =
  'Instagram Stories via the API require a Business or professional Instagram account that is connected properly (instagram_content_publish). Interactive stickers and links are not supported.'

/** True for Meta permission / professional-account failures — not generic (#10) noise or timeouts. */
export function isStoryAccountPermissionError(cause: unknown): boolean {
  const raw = cause instanceof Error ? cause.message : String(cause ?? '')
  if (/professional account|business account|instagram_content_publish/i.test(raw)) return true
  if (!(cause instanceof MetaApiError)) return false
  if (cause.code !== 10 && cause.code !== 200) return false
  if (/\(#10\) An unexpected error has occurred/i.test(raw)) return false
  return /permission|not authorized|does not have (?:the )?(?:permission|capability)|access (?:is )?(?:denied|blocked)|OAuthException/i.test(
    raw,
  )
}

/** Turns a Meta error into a user-facing story publish failure. */
export function formatStoryPublishError(cause: unknown): string {
  const raw = cause instanceof Error ? cause.message : 'Publishing the story failed.'
  if (isStoryAccountPermissionError(cause)) return `${raw} ${STORY_ACCOUNT_HINT}`
  return raw
}
