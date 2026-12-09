/**
 * Client-safe types and formatters for the Rendimiento admin view.
 * Do not import server modules (supabase, crypto, insights-sync) here.
 */

export const CHICAGO_TZ = 'America/Chicago'

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/** Validate post UUID for lazy history GET (client + server). */
export function isRendimientoPostId(id: string): boolean {
  return UUID_RE.test(id)
}

export type InsightsErrorCode =
  | 'token_expired'
  | 'missing_permission'
  | 'media_not_found'
  | 'meta_error'
  | 'rate_limited'
  | 'unsupported_platform'

export type InsightSnapshot = {
  id: string
  post_id: string
  account_id: string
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
  /** Stable Storage URL for reel thumbnails (copied from Graph); null until backfilled. */
  thumbnail_url: string | null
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
      timeZone: CHICAGO_TZ,
      dateStyle: 'short',
      timeStyle: 'short',
    }).format(new Date(iso))
  } catch {
    return iso
  }
}

/** YYYY-MM-DD in America/Chicago for filter comparisons (avoids UTC midnight skew). */
export function chicagoDateKey(iso: string | null | undefined): string | null {
  if (!iso) return null
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: CHICAGO_TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(iso))
  } catch {
    return null
  }
}

/**
 * Nulls always sort last. Non-null values compare ascending when dir=1, descending when dir=-1.
 */
export function compareNullableNumber(
  a: number | null | undefined,
  b: number | null | undefined,
  dir: 1 | -1,
): number {
  const aNull = a == null
  const bNull = b == null
  if (aNull && bNull) return 0
  if (aNull) return 1
  if (bNull) return -1
  return (a - b) * dir
}
