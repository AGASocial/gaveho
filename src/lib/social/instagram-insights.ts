// Instagram Graph API Insights for published media
import { supabaseAdmin } from '@/lib/supabase'
import { decryptToken } from './crypto'
import { type ApiHost, MetaApiError } from './instagram'

const GRAPH_VERSION = process.env.META_GRAPH_API_VERSION || process.env.INSTAGRAM_GRAPH_API_VERSION || 'v23.0'
const graphBase = (host: ApiHost) => `https://graph.${host}.com/${GRAPH_VERSION}`

type Api = { token: string; host: ApiHost }
type MetaErrorResponse = { error?: { message?: string; code?: number; type?: string; error_subcode?: number }; error_message?: string }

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

/** REELS-only metrics valid on Instagram Login + Facebook Login insights. */
export const REEL_INSIGHTS_EXTRA_METRICS = [
  'ig_reels_avg_watch_time',
  'ig_reels_video_view_total_time',
] as const

export function insightsMetricsForMediaType(mediaType: string): string[] {
  if (mediaType === 'reel') {
    return [...MEDIA_INSIGHTS_METRICS, ...REEL_INSIGHTS_EXTRA_METRICS]
  }
  return [...MEDIA_INSIGHTS_METRICS]
}

async function metaRequest<T>(api: Api, path: string): Promise<T> {
  const response = await fetch(`${graphBase(api.host)}/${path}`, {
    headers: { Authorization: `Bearer ${api.token}` },
    cache: 'no-store',
  })
  const data = (await response.json().catch(() => ({}))) as T & MetaErrorResponse
  if (!response.ok) {
    throw new MetaApiError(
      data.error?.code ?? response.status,
      data.error?.message ?? data.error_message ?? 'Request failed',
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
  media_type: 'image' | 'reel'
  metrics: {
    views?: number
    reach?: number
    likes?: number
    comments?: number
    saved?: number
    shares?: number
    total_interactions?: number
    ig_reels_avg_watch_time?: number
    ig_reels_video_view_total_time?: number
  }
}

const INSIGHTS_PERMISSION = 'instagram_business_manage_insights'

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
    // Media deleted / unavailable before permission heuristics (code 100 often says "missing permissions").
    if (
      error.code === 24 ||
      (error.code === 100 &&
        /does not exist|cannot be loaded|unsupported get request|media.*(not found|does not exist|invalid|unavailable)|object with id/i.test(
          error.message,
        )) ||
      /media.*(not found|does not exist|invalid|unavailable)/i.test(error.message)
    ) {
      return { status: 404, error: 'Published media is not available on Instagram.' }
    }
    // Real permission loss: Graph codes 10 / 200 only (not bare /access/i).
    if (error.code === 10 || error.code === 200) {
      return {
        status: 403,
        error: `Missing or restricted Instagram insights access. Ensure the app has ${INSIGHTS_PERMISSION} and Advanced Access if needed.`,
      }
    }
    return { status: 502, error: 'Instagram insights request failed.' }
  }
  console.error('[agent-social] Instagram insights error:', error instanceof Error ? error.message : error)
  return { status: 502, error: 'Could not fetch insights.' }
}

/**
 * Fetch Instagram insights for a published media item given an already-resolved API client.
 *
 * Required permission (Instagram Login): instagram_business_manage_insights
 */
export async function fetchInstagramMediaInsights(
  api: Api,
  mediaId: string,
  mediaType: string,
): Promise<InstagramInsights> {
  const isReel = mediaType === 'reel'
  const metrics = insightsMetricsForMediaType(mediaType)

  const path = `${encodeURIComponent(mediaId)}/insights?metric=${metrics.join(',')}`
  const response = await metaRequest<{ data?: Array<{ name: string; values: Array<{ value: number }> }> }>(api, path)

  const result: InstagramInsights = {
    media_id: mediaId,
    media_type: isReel ? 'reel' : 'image',
    metrics: {},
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
