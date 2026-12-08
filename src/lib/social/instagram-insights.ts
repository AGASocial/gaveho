// Instagram Graph API Insights for published media
import { supabaseAdmin } from '@/lib/supabase'
import { decryptToken } from './crypto'
import { type ApiHost, MetaApiError } from './instagram'

const GRAPH_VERSION = process.env.META_GRAPH_API_VERSION || process.env.INSTAGRAM_GRAPH_API_VERSION || 'v23.0'
const graphBase = (host: ApiHost) => `https://graph.${host}.com/${GRAPH_VERSION}`

type Api = { token: string; host: ApiHost }
type MetaErrorResponse = { error?: { message?: string; code?: number }; error_message?: string }

async function metaRequest<T>(api: Api, path: string): Promise<T> {
  const response = await fetch(`${graphBase(api.host)}/${path}`, {
    headers: { Authorization: `Bearer ${api.token}` },
    cache: 'no-store',
  })
  const data = (await response.json().catch(() => ({}))) as T & MetaErrorResponse
  if (!response.ok) {
    throw new MetaApiError(
      data.error?.code ?? response.status,
      data.error?.message ?? data.error_message ?? 'Request failed'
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
    impressions?: number
    reach?: number
    likes?: number
    comments?: number
    saved?: number
    shares?: number
    // Reel-specific metrics
    plays?: number
    total_interactions?: number
  }
  error?: string
}

/**
 * Fetch Instagram insights for a published media item.
 * 
 * Required permissions: instagram_manage_insights
 * 
 * Note: Meta API may return error 200 (API access blocked) if the app lacks permissions
 * or is restricted. This can happen even with valid tokens if the app is not approved
 * for instagram_manage_insights or if there are API access restrictions.
 */
export async function getInstagramInsights(
  accountId: string,
  mediaId: string,
  mediaType: string
): Promise<InstagramInsights> {
  const account = await loadAccountWithToken(accountId)
  const api: Api = { token: account.token, host: account.api_host }
  
  const isReel = mediaType === 'reel'
  
  // Define metrics based on media type
  // Images/carousels: impressions, reach, likes, comments, saved, shares
  // Reels: plays, reach, likes, comments, saved, shares, total_interactions
  const imageMetrics = ['impressions', 'reach', 'likes', 'comments', 'saved', 'shares']
  const reelMetrics = ['plays', 'reach', 'likes', 'comments', 'saved', 'shares', 'total_interactions']
  const metrics = isReel ? reelMetrics : imageMetrics
  
  try {
    // Request insights from Instagram Graph API
    const path = `${encodeURIComponent(mediaId)}/insights?metric=${metrics.join(',')}`
    const response = await metaRequest<{ data?: Array<{ name: string; values: Array<{ value: number }> }> }>(api, path)
    
    const result: InstagramInsights = {
      media_id: mediaId,
      media_type: isReel ? 'reel' : 'image',
      metrics: {},
    }
    
    // Parse the insights data
    if (response.data) {
      for (const metric of response.data) {
        const value = metric.values?.[0]?.value
        if (value !== undefined && value !== null) {
          result.metrics[metric.name as keyof typeof result.metrics] = value
        }
      }
    }
    
    return result
  } catch (error) {
    // Re-throw MetaApiError to preserve error details
    if (error instanceof MetaApiError) {
      throw error
    }
    // Wrap other errors
    throw new Error(error instanceof Error ? error.message : 'Failed to fetch insights')
  }
}
