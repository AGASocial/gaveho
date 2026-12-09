/**
 * Client-safe types and formatters for the Rendimiento admin view.
 * Do not import server modules (supabase, crypto, insights-sync) here.
 */

export type InsightsErrorCode =
  | 'token_expired'
  | 'missing_permission'
  | 'media_not_found'
  | 'meta_error'
  | 'unsupported_platform'

export type InsightSnapshot = {
  id: string
  post_id: string
  account_id: string | null
  captured_at: string
  status: 'ok' | 'error' | 'skipped'
  error_code: InsightsErrorCode | null
  error_message: string | null
  views: number | null
  reach: number | null
  likes: number | null
  comments: number | null
  saved: number | null
  shares: number | null
  total_interactions: number | null
  avg_watch_time_ms: number | null
  video_view_total_time_ms: number | null
}

export type RendimientoPost = {
  id: string
  account_id: string
  account_username: string | null
  account_label: string
  platform: string
  media_type: string
  media_urls: string[]
  cover_url: string | null
  caption: string
  published_at: string | null
  published_permalink: string | null
  category: string | null
  topic: string | null
  summary: string | null
  notes: string | null
  blog_url: string | null
  latest: InsightSnapshot | null
  history: InsightSnapshot[]
}

export type AccountBanner = {
  accountId: string
  username: string
  message: string
  errorCode: InsightsErrorCode
}

export type MetricAverages = {
  key: string
  count: number
  views: number | null
  reach: number | null
  likes: number | null
  comments: number | null
  saved: number | null
  shares: number | null
  total_interactions: number | null
}

export type RendimientoPayload = {
  posts: RendimientoPost[]
  banners: AccountBanner[]
  byCategory: MetricAverages[]
  byAccount: MetricAverages[]
  top5: Array<{
    id: string
    account: string
    topic: string | null
    views: number | null
    permalink: string | null
  }>
  accounts: Array<{ id: string; username: string | null; label: string; platform: string }>
  categories: string[]
}

export function displayMediaType(mediaType: string, mediaUrls: string[]): string {
  if (mediaType === 'reel') return 'reel'
  if ((mediaUrls?.length ?? 0) > 1) return 'carrusel'
  return 'imagen'
}

export function formatWatchSeconds(ms: number | null | undefined): string {
  if (ms == null) return '—'
  const s = ms / 1000
  if (s < 10) return `${s.toFixed(1)} s`
  return `${Math.round(s)} s`
}

export function formatChicago(iso: string | null | undefined): string {
  if (!iso) return '—'
  try {
    return new Intl.DateTimeFormat('es-MX', {
      timeZone: 'America/Chicago',
      dateStyle: 'short',
      timeStyle: 'short',
    }).format(new Date(iso))
  } catch {
    return iso
  }
}
