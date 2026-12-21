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
  'shares',
  'total_interactions',
  'navigation',
  'follows',
  'profile_visits',
] as const

/**
 * Mid Story fallback when Meta rejects the full list (code 100 incompatible metric).
 * Keeps navigation so a later breakdown call can still split tap/swipe actions.
 */
export const MID_STORY_INSIGHTS_METRICS = ['views', 'reach', 'replies', 'navigation'] as const

/** Final Story fallback when Meta still rejects the mid list. */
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

export type InsightsFetchOptions = {
  /** Per-call timeout ceiling; Graph uses min(default, this, remaining deadline). */
  requestTimeoutMs?: number
  /** Absolute epoch ms; remaining time is checked before each Graph call. */
  deadlineMs?: number
}

/** Meta returned HTTP 200 for a Story with no parsed metric values. */
export class EmptyStoryInsightsError extends Error {
  constructor(message = 'Instagram returned an empty Story insights payload.') {
    super(message)
    this.name = 'EmptyStoryInsightsError'
  }
}

export function storyInsightsHasParsedMetrics(
  metrics: InstagramInsights['metrics'],
): boolean {
  return Object.values(metrics).some(
    (value) => typeof value === 'number' && Number.isFinite(value),
  )
}

export function remainingInsightsMs(
  deadlineMs: number | undefined,
  now = Date.now(),
): number | null {
  if (deadlineMs == null) return null
  return deadlineMs - now
}

/**
 * Graph timeout for the next insights call.
 * Returns 0 when the deadline has already passed so callers can fail closed.
 */
export function computeInsightsFetchTimeoutMs(
  opts?: InsightsFetchOptions,
  now = Date.now(),
  defaultTimeout = META_INSIGHTS_FETCH_TIMEOUT_MS,
): number {
  const remaining = remainingInsightsMs(opts?.deadlineMs, now)
  if (remaining != null && remaining <= 0) return 0
  let timeout = defaultTimeout
  if (opts?.requestTimeoutMs != null && Number.isFinite(opts.requestTimeoutMs)) {
    timeout = Math.min(timeout, opts.requestTimeoutMs)
  }
  if (remaining != null) timeout = Math.min(timeout, remaining)
  return timeout
}

function throwInsightsTimeout(): never {
  throw Object.assign(new Error('The operation was aborted due to timeout'), {
    name: 'TimeoutError',
  })
}

function assertInsightsDeadline(opts?: InsightsFetchOptions): void {
  const remaining = remainingInsightsMs(opts?.deadlineMs)
  if (remaining != null && remaining <= 0) throwInsightsTimeout()
}

async function metaRequest<T>(api: Api, path: string, opts?: InsightsFetchOptions): Promise<T> {
  // AbortSignal.timeout: hung Graph calls must not burn the sync soft budget.
  // Timeouts propagate as TimeoutError/AbortError → classifyInsightsError (non-fatal).
  assertInsightsDeadline(opts)
  const timeoutMs = computeInsightsFetchTimeoutMs(opts)
  if (timeoutMs <= 0) throwInsightsTimeout()
  const response = await fetch(`${graphBase(api.host)}/${path}`, {
    headers: { Authorization: `Bearer ${api.token}` },
    cache: 'no-store',
    signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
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
    taps_forward?: number
    taps_back?: number
    exits?: number
    swipe_forward?: number
    follows?: number
    profile_visits?: number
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
 * Story insights with fewer than 5 viewers: Meta returns code 10 and
 * "Not enough viewers for the media to show insights". Distinct from permission loss.
 */
export function isInsufficientStoryViewersError(error: unknown): boolean {
  if (!(error instanceof MetaApiError)) return false
  if (error.code !== 10) return false
  return /not enough viewers/i.test(error.message)
}

type StoryNavigationBreakdown = {
  taps_forward?: number
  taps_back?: number
  exits?: number
  swipe_forward?: number
}

type InsightsMetricRow = {
  name: string
  values?: Array<{ value: number }>
  total_value?: {
    value?: number
    breakdowns?: Array<{
      results?: Array<{ dimension_values?: string[]; value?: number }>
    }>
  }
}

/**
 * Parse Story navigation breakdown results case-insensitively.
 * Expects data[0].total_value.breakdowns[0].results from a navigation-only request.
 */
export function parseStoryNavigationBreakdown(response: {
  data?: InsightsMetricRow[]
}): StoryNavigationBreakdown {
  const results = response.data?.[0]?.total_value?.breakdowns?.[0]?.results ?? []
  const out: StoryNavigationBreakdown = {}
  for (const row of results) {
    const key = (row.dimension_values?.[0] ?? '').trim().toLowerCase()
    const value = row.value
    if (typeof value !== 'number' || !Number.isFinite(value)) continue
    if (key === 'tap_forward') out.taps_forward = value
    else if (key === 'tap_back') out.taps_back = value
    else if (key === 'tap_exit') out.exits = value
    else if (key === 'swipe_forward') out.swipe_forward = value
  }
  return out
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
    if (isInsufficientStoryViewersError(error)) {
      return { status: 502, error: 'Instagram insights request failed.' }
    }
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

function metricNumericValue(metric: InsightsMetricRow): number | undefined {
  const fromValues = metric.values?.[0]?.value
  if (fromValues !== undefined && fromValues !== null) return fromValues
  const fromTotal = metric.total_value?.value
  if (fromTotal !== undefined && fromTotal !== null) return fromTotal
  return undefined
}

function parseInsightsResponse(
  mediaId: string,
  mediaType: string,
  response: { data?: InsightsMetricRow[] },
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
      const value = metricNumericValue(metric)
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
  opts?: InsightsFetchOptions,
): Promise<{ data?: InsightsMetricRow[] }> {
  assertInsightsDeadline(opts)
  const path = `${encodeURIComponent(mediaId)}/insights?metric=${metrics.join(',')}`
  return metaRequest(api, path, opts)
}

/**
 * Best-effort Story navigation breakdown. Must be a separate request:
 * Meta errors if breakdown=story_navigation_action_type is combined with other metrics.
 */
async function fetchStoryNavigationBreakdown(
  api: Api,
  mediaId: string,
  opts?: InsightsFetchOptions,
): Promise<StoryNavigationBreakdown> {
  assertInsightsDeadline(opts)
  const path =
    `${encodeURIComponent(mediaId)}/insights?metric=navigation&breakdown=story_navigation_action_type`
  const response = await metaRequest<{ data?: InsightsMetricRow[] }>(api, path, opts)
  return parseStoryNavigationBreakdown(response)
}

function storyMetricAttempts(): string[][] {
  return [
    [...STORY_INSIGHTS_METRICS],
    [...MID_STORY_INSIGHTS_METRICS],
    [...CORE_STORY_INSIGHTS_METRICS],
  ]
}

/**
 * Fetch Instagram insights for a published media item given an already-resolved API client.
 *
 * Required permission (Instagram Login): instagram_business_manage_insights
 * On code 100 incompatible-metric, stories retry MID then CORE Story metrics;
 * other media retries CORE_MEDIA_INSIGHTS_METRICS.
 * Stories then attempt a separate navigation breakdown (best-effort).
 */
export async function fetchInstagramMediaInsights(
  api: Api,
  mediaId: string,
  mediaType: string,
  opts?: InsightsFetchOptions,
): Promise<InstagramInsights> {
  const attempts =
    mediaType === 'story'
      ? storyMetricAttempts()
      : [insightsMetricsForMediaType(mediaType), insightsFallbackMetricsForMediaType(mediaType)]

  let lastError: unknown
  let parsed: InstagramInsights | null = null
  for (let i = 0; i < attempts.length; i++) {
    const metrics = attempts[i]!
    try {
      assertInsightsDeadline(opts)
      const response = await requestMediaInsights(api, mediaId, metrics, opts)
      parsed = parseInsightsResponse(
        mediaId,
        mediaType,
        response,
        i === 0 ? undefined : metrics,
      )
      break
    } catch (err) {
      lastError = err
      if (!isIncompatibleMetricError(err) || i === attempts.length - 1) throw err
    }
  }
  if (!parsed) throw lastError

  if (mediaType === 'story') {
    // HTTP 200 + data: [] (or rows with no numeric values) must not become an all-null ok snapshot.
    if (!storyInsightsHasParsedMetrics(parsed.metrics)) {
      throw new EmptyStoryInsightsError()
    }
    const remaining = remainingInsightsMs(opts?.deadlineMs)
    if (remaining == null || remaining > 0) {
      try {
        const breakdown = await fetchStoryNavigationBreakdown(api, mediaId, opts)
        parsed.metrics = { ...parsed.metrics, ...breakdown }
      } catch (err) {
        console.warn(
          '[instagram-insights] story navigation breakdown failed:',
          mediaId,
          err instanceof Error ? err.message : err,
        )
      }
    }
  }

  return parsed
}

/**
 * Lightweight media-object read for VIDEO/REELS cover frames.
 * Meta CDN `thumbnail_url` values expire — callers must copy into durable storage.
 * One Graph call; does not include insights metrics.
 */
export async function fetchInstagramMediaThumbnailUrl(
  api: Api,
  mediaId: string,
  opts?: InsightsFetchOptions,
): Promise<string | null> {
  const data = await metaRequest<{ thumbnail_url?: string | null }>(
    api,
    `${encodeURIComponent(mediaId)}?fields=thumbnail_url,media_type`,
    opts,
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
