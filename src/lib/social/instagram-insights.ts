// Instagram Graph API Insights for published media
import { supabaseAdmin } from '@/lib/supabase'
import { decryptToken } from './crypto'
import { type ApiHost, MetaApiError } from './instagram'

const GRAPH_VERSION = process.env.META_GRAPH_API_VERSION || process.env.INSTAGRAM_GRAPH_API_VERSION || 'v23.0'
const graphBase = (host: ApiHost) => `https://graph.${host}.com/${GRAPH_VERSION}`

type Api = { token: string; host: ApiHost }
type MetaErrorResponse = {
  error?: { message?: string; code?: number; type?: string; error_subcode?: number }
  error_message?: string
}

/** Shared media insights metrics (FEED + REELS). `impressions`/`plays` deprecated Apr 21 2025. */
export const MEDIA_INSIGHTS_METRICS = [
  'views',
  'reach',
  'likes',
  'comments',
  'saved',
  'shares',
  'total_interactions',
] as const

/**
 * Core metrics retry set when Meta rejects the full list (code 100 incompatible metric).
 * Omits shares / total_interactions which historically fail on carousels / small accounts.
 */
export const CORE_MEDIA_INSIGHTS_METRICS = [
  'views',
  'reach',
  'likes',
  'comments',
  'saved',
] as const

/** REELS-only metrics valid on Instagram Login + Facebook Login insights. */
export const REEL_INSIGHTS_EXTRA_METRICS = [
  'ig_reels_avg_watch_time',
  'ig_reels_video_view_total_time',
] as const

/** Story metrics (FEED likes/comments/saved are incompatible with STORY). */
export const STORY_INSIGHTS_METRICS = [
  'views',
  'reach',
  'replies',
  'navigation',
  'shares',
  'total_interactions',
] as const

/** Story fallback when Meta rejects the full Story metric list. */
export const CORE_STORY_INSIGHTS_METRICS = ['views', 'reach', 'replies'] as const

export function insightsMetricsForMediaType(mediaType: string): string[] {
  if (mediaType === 'reel') {
    return [...MEDIA_INSIGHTS_METRICS, ...REEL_INSIGHTS_EXTRA_METRICS]
  }
  if (mediaType === 'story') {
    return [...STORY_INSIGHTS_METRICS]
  }
  return [...MEDIA_INSIGHTS_METRICS]
}

export function insightsFallbackMetricsForMediaType(mediaType: string): string[] {
  return mediaType === 'story' ? [...CORE_STORY_INSIGHTS_METRICS] : [...CORE_MEDIA_INSIGHTS_METRICS]
}

/** True when Meta rejects the request because a requested metric is unsupported for that media. */
export function isIncompatibleMetricError(error: unknown): boolean {
  if (!(error instanceof MetaApiError)) return false
  if (error.code !== 100) return false
  return /incompatible\s+metric|metric[\s\S]*(?:incompatible|not (?:supported|available)|unsupported|invalid)|unsupported.*metric|non-?existing field|(?:tried to|cannot) (?:fetch|get|retrieve).*metric/i.test(
    error.message,
  )
}

/** Per-request ceiling so one hung Graph call cannot burn the sync time budget. */
export const META_INSIGHTS_FETCH_TIMEOUT_MS = 15_000

async function metaRequest<T>(api: Api, path: string): Promise<T> {
  // AbortSignal.timeout: hung Graph calls must not burn the sync soft budget.
  // Timeouts propagate as TimeoutError/AbortError → classifyInsightsError (non-fatal).
  const response = await fetch(`${graphBase(api.host)}/${path}`, {
    headers: { Authorization: `Bearer ${api.token}` },
    cache: 'no-store',
    signal: AbortSignal.timeout(META_INSIGHTS_FETCH_TIMEOUT_MS),
  })
  const data = (await response.json().catch(() => ({}))) as T & MetaErrorResponse
  if (!response.ok) {
    throw new MetaApiError(
      data.error?.code ?? response.status,
      data.error?.message ?? data.error_message ?? 'Request failed',
      data.error?.error_subcode,
    )
  }
  return data
}

type AccountRow = {
  id: string
  platform: string
  api_host: ApiHost | 'tiktok'
  ig_user_id: string | null
  access_token_encrypted: string
  is_active: boolean
}

async function loadAccountWithToken(accountId: string): Promise<{ id: string; platform: string; api_host: ApiHost; ig_user_id: string; token: string }> {
  const { data, error } = await supabaseAdmin()
    .from('gaveho_social_accounts')
    .select('id,platform,api_host,ig_user_id,access_token_encrypted,is_active')
    .eq('id', accountId)
    .maybeSingle<AccountRow>()

  if (error || !data) throw new Error('Social account not found.')
  if (!data.is_active) throw new Error('Social account is disabled.')
  if (data.platform !== 'instagram' || !data.ig_user_id) {
    throw new Error(`Insights not supported for ${data.platform}.`)
  }
  if (data.api_host === 'tiktok') throw new Error('Invalid API host for Instagram account.')

  return {
    id: data.id,
    platform: data.platform,
    api_host: data.api_host,
    ig_user_id: data.ig_user_id,
    token: decryptToken(data.access_token_encrypted),
  }
}

export type InstagramInsights = {
  media_id: string
  media_type: 'image' | 'reel' | 'story'
  metrics: {
    views?: number
    reach?: number
    likes?: number
    comments?: number
    saved?: number
    shares?: number
    total_interactions?: number
    replies?: number
    navigation?: number
    ig_reels_avg_watch_time?: number
    ig_reels_video_view_total_time?: number
  }
  /** Present when a full metric list failed and the core set was used instead. */
  metrics_fallback?: string[]
}

const INSIGHTS_PERMISSION = 'instagram_business_manage_insights'

/**
 * Wording / subcodes that clearly indicate insights permission loss (not per-media).
 * Do NOT match bare Graph `(#10)` / `(#200)` — Meta often returns
 * `(#10) An unexpected error has occurred` as ephemeral noise (still code 10).
 * Do NOT match bare "permission(s)" or "oauth" — those appear in deleted-object
 * and temporary-glitch messages.
 */
export function isClearInsightsPermissionLoss(message: string, subcode?: number): boolean {
  // Known Graph permission / OAuth-style subcodes on codes 10 / 200.
  if (subcode === 458 || subcode === 459 || subcode === 464 || subcode === 467) return true
  return (
    /instagram_business_manage_insights/i.test(message) ||
    /does not have (?:the )?(?:permission|capability)/i.test(message) ||
    /access (?:is )?(?:denied|blocked|restricted)/i.test(message)
  )
}

/**
 * Tight Meta wording for deleted / unloadable media (codes 24 and 100 only).
 * Do not match bare "object with id" or loose "media … invalid/unavailable".
 */
export function isMetaMediaNotFoundMessage(message: string): boolean {
  return /does not exist|cannot be loaded|unsupported get request/i.test(message)
}

/**
 * Map Meta / load errors to an HTTP response. Never leak raw Meta messages to the client.
 * Detail stays in server logs.
 */
export function mapInsightsError(error: unknown): { status: number; error: string } {
  if (error instanceof MetaApiError) {
    console.error('[agent-social] Instagram insights Meta error:', error.code, error.message)
    if (error.code === 190) {
      return { status: 401, error: 'Instagram access token expired or invalid. Reconnect the account.' }
    }
    // Graph 10 / 200 first: clear permission loss → 403; never treat as media 404.
    if (
      (error.code === 10 || error.code === 200) &&
      isClearInsightsPermissionLoss(error.message, error.subcode)
    ) {
      return {
        status: 403,
        error: `Missing or restricted Instagram insights access. Ensure the app has ${INSIGHTS_PERMISSION} and Advanced Access if needed.`,
      }
    }
    // media_not_found only for Meta 24 / tight 100 (never 1/10/200 or bare "object with id").
    if (
      error.code === 24 ||
      (error.code === 100 && isMetaMediaNotFoundMessage(error.message))
    ) {
      return { status: 404, error: 'Published media is not available on Instagram.' }
    }
    return { status: 502, error: 'Instagram insights request failed.' }
  }
  console.error('[agent-social] Instagram insights error:', error instanceof Error ? error.message : error)
  return { status: 502, error: 'Could not fetch insights.' }
}

function parseInsightsResponse(
  mediaId: string,
  mediaType: string,
  response: { data?: Array<{ name: string; values: Array<{ value: number }> }> },
  metricsFallback?: string[],
): InstagramInsights {
  const isReel = mediaType === 'reel'
  const result: InstagramInsights = {
    media_id: mediaId,
    media_type: isReel ? 'reel' : mediaType === 'story' ? 'story' : 'image',
    metrics: {},
    ...(metricsFallback ? { metrics_fallback: metricsFallback } : {}),
  }

  if (response.data) {
    for (const metric of response.data) {
      const value = metric.values?.[0]?.value
      if (value !== undefined && value !== null) {
        result.metrics[metric.name as keyof typeof result.metrics] = value
      }
    }
  }

  return result
}

async function requestMediaInsights(
  api: Api,
  mediaId: string,
  metrics: string[],
): Promise<{ data?: Array<{ name: string; values: Array<{ value: number }> }> }> {
  const path = `${encodeURIComponent(mediaId)}/insights?metric=${metrics.join(',')}`
  return metaRequest(api, path)
}

/**
 * Fetch Instagram insights for a published media item given an already-resolved API client.
 *
 * Required permission (Instagram Login): instagram_business_manage_insights
 * On code 100 incompatible-metric, retries with CORE_STORY_INSIGHTS_METRICS for stories
 * and CORE_MEDIA_INSIGHTS_METRICS otherwise.
 */
export async function fetchInstagramMediaInsights(
  api: Api,
  mediaId: string,
  mediaType: string,
): Promise<InstagramInsights> {
  const metrics = insightsMetricsForMediaType(mediaType)
  const core = insightsFallbackMetricsForMediaType(mediaType)

  try {
    const response = await requestMediaInsights(api, mediaId, metrics)
    return parseInsightsResponse(mediaId, mediaType, response)
  } catch (err) {
    if (!isIncompatibleMetricError(err)) throw err
    // Avoid retrying the same set if the caller already asked for core-only.
    const alreadyCore =
      metrics.length === core.length && metrics.every((m, i) => m === core[i])
    if (alreadyCore) throw err

    const response = await requestMediaInsights(api, mediaId, core)
    return parseInsightsResponse(mediaId, mediaType, response, core)
  }
}

/**
 * Lightweight media-object read for VIDEO/REELS cover frames.
 * Meta CDN `thumbnail_url` values expire — callers must copy into durable storage.
 * One Graph call; does not include insights metrics.
 */
export async function fetchInstagramMediaThumbnailUrl(
  api: Api,
  mediaId: string,
): Promise<string | null> {
  const data = await metaRequest<{ thumbnail_url?: string | null }>(
    api,
    `${encodeURIComponent(mediaId)}?fields=thumbnail_url,media_type`,
  )
  const url = data.thumbnail_url?.trim()
  return url || null
}

/**
 * Fetch Instagram insights for a published media item.
 *
 * Required permission (Instagram Login): instagram_business_manage_insights
 */
export async function getInstagramInsights(
  accountId: string,
  mediaId: string,
  mediaType: string,
): Promise<InstagramInsights> {
  const account = await loadAccountWithToken(accountId)
  return fetchInstagramMediaInsights({ token: account.token, host: account.api_host }, mediaId, mediaType)
}
