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
  | 'youtube_error'
  | 'story_insufficient_viewers'
  | 'story_expired'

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
  replies: number | null
  navigation: number | null
  taps_forward: number | null
  taps_back: number | null
  exits: number | null
  swipe_forward: number | null
  follows: number | null
  profile_visits: number | null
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
  published_media_id: string | null
  story_metrics_finalized_at: string | null
  category: string | null
  topic: string | null
  summary: string | null
  notes: string | null
  blog_url: string | null
  /** Compact metadata fields for table badges (bounded). Full object via expand. */
  producer: string | null
  style: string | null
  series: string | null
  duration_sec: number | null
  tags: string[]
  /** Truncated metadata for list payload; full loaded on expand. */
  metadata: Record<string, unknown> | null
  latest: InsightSnapshot | null
  history: InsightSnapshot[]
}

export type WorkingGroupBy = 'style' | 'producer' | 'category' | 'series' | 'tag'

export type WorkingGroupRow = {
  key: string
  count: number
  avg_views: number | null
  avg_likes: number | null
  avg_shares: number | null
  avg_saves: number | null
  /**
   * Per-post: (likes+comments+saves+shares)/views only when views > 0 and all four
   * interaction fields are present; otherwise null. Group averages ignore null rates.
   */
  engagement_rate: number | null
}

export const SIN_DATO_BUCKET = 'sin dato'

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
  /** Precomputed “Qué está funcionando” by style (default). Client can regroup via pure helpers. */
  byWorking: WorkingGroupRow[]
  top5: Array<{
    id: string
    account: string
    topic: string | null
    views: number | null
    permalink: string | null
  }>
  accounts: Array<{ id: string; username: string | null; label: string; platform: string }>
  categories: string[]
  producers: string[]
  styles: string[]
  seriesList: string[]
  allTags: string[]
  /** True when no post in the payload has useful metadata (show agent hint). */
  metadataSparse: boolean
}

export function displayMediaType(mediaType: string, mediaUrls: string[], platform?: string): string {
  if (mediaType === 'reel') return platform === 'youtube' ? 'video' : 'reel'
  if (mediaType === 'story') return 'story'
  if ((mediaUrls?.length ?? 0) > 1) return 'carrusel'
  return 'imagen'
}

export type StoryCaptureState = 'active' | 'finalized' | 'expired_no_data' | 'no_media_id' | null

/** Unfinalized Stories stay "active" through the 24 h–24 h 30 m grace window. */
const STORY_FINALIZE_AFTER_MS = (24 * 60 + 30) * 60 * 1000

/** Story capture lifecycle for Rendimiento badges. Non-stories return null. */
export function storyCaptureState(
  post: Pick<
    RendimientoPost,
    'media_type' | 'published_at' | 'published_media_id' | 'story_metrics_finalized_at' | 'latest'
  >,
  now: Date = new Date(),
): StoryCaptureState {
  if (post.media_type !== 'story') return null
  if (!post.published_media_id) return 'no_media_id'

  const latestOk = post.latest?.status === 'ok'
  if (post.story_metrics_finalized_at) {
    return latestOk ? 'finalized' : 'expired_no_data'
  }

  const publishedMs = post.published_at ? new Date(post.published_at).getTime() : NaN
  const age = Number.isFinite(publishedMs) ? now.getTime() - publishedMs : 0
  // Keep the grace window open until 24 h 30 m so a late capture is not shown as expired.
  if (age >= STORY_FINALIZE_AFTER_MS) {
    return latestOk ? 'finalized' : 'expired_no_data'
  }
  return 'active'
}

/** Spanish badge copy for Story capture / Meta viewer-floor states. */
export function storyStatusLabel(
  post: Pick<
    RendimientoPost,
    'media_type' | 'published_at' | 'published_media_id' | 'story_metrics_finalized_at' | 'latest'
  >,
  now: Date = new Date(),
): string | null {
  const state = storyCaptureState(post, now)
  if (!state) return null
  if (state === 'no_media_id') return 'Sin ID de medio'
  if (post.latest?.error_code === 'story_insufficient_viewers' && state === 'active') {
    return '< 5 vistas'
  }
  if (state === 'finalized') return 'Guardada · 24h'
  if (state === 'expired_no_data') return 'Expiró sin datos'
  return 'Activa · captura antes de 24h'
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

function avg(nums: number[]): number | null {
  if (!nums.length) return null
  return nums.reduce((a, b) => a + b, 0) / nums.length
}

/**
 * Engagement rate for one post: (likes+comments+saves+shares) / views.
 * Returns null when views is null/≤0, or when any of the four interaction fields is null
 * (partial Meta payloads are ignored — same “no invented zeros” rule as group averages).
 */
export function engagementRateFromLatest(
  latest: Pick<InsightSnapshot, 'views' | 'likes' | 'comments' | 'saved' | 'shares'> | null | undefined,
): number | null {
  if (!latest || latest.views == null || latest.views <= 0) return null
  const { likes, comments, saved, shares } = latest
  if (likes == null || comments == null || saved == null || shares == null) return null
  return (likes + comments + saved + shares) / latest.views
}

type WorkingPost = {
  producer: string | null
  style: string | null
  category: string | null
  series: string | null
  tags: string[]
  latest: InsightSnapshot | null
}

function groupKeysForPost(p: WorkingPost, by: WorkingGroupBy): string[] {
  switch (by) {
    case 'style':
      return [p.style?.trim() ? p.style.trim() : SIN_DATO_BUCKET]
    case 'producer':
      return [p.producer?.trim() ? p.producer.trim() : SIN_DATO_BUCKET]
    case 'category':
      return [p.category?.trim() ? p.category.trim() : SIN_DATO_BUCKET]
    case 'series':
      return [p.series?.trim() ? p.series.trim() : SIN_DATO_BUCKET]
    case 'tag': {
      const tags = (p.tags ?? []).map((t) => t.trim()).filter(Boolean)
      return tags.length ? tags : [SIN_DATO_BUCKET]
    }
  }
}

/**
 * Group posts by style | producer | category | series | tag.
 * Uses latest snapshot; ignores nulls in averages (does not treat as zero).
 * Tags: a post counts once per tag. Sorted by avg_views desc.
 * Always includes a "sin dato" bucket when any post lacks the grouping field.
 */
export function aggregateWorkingGroups(
  posts: WorkingPost[],
  by: WorkingGroupBy,
): WorkingGroupRow[] {
  const ok = posts.filter((p) => p.latest?.status === 'ok')
  const groups = new Map<string, WorkingPost[]>()
  for (const p of ok) {
    for (const key of groupKeysForPost(p, by)) {
      const list = groups.get(key) ?? []
      list.push(p)
      groups.set(key, list)
    }
  }

  const rows: WorkingGroupRow[] = [...groups.entries()].map(([key, list]) => {
    const views = list.map((p) => p.latest!.views).filter((n): n is number => n != null)
    const likes = list.map((p) => p.latest!.likes).filter((n): n is number => n != null)
    const shares = list.map((p) => p.latest!.shares).filter((n): n is number => n != null)
    const saves = list.map((p) => p.latest!.saved).filter((n): n is number => n != null)
    const rates = list
      .map((p) => engagementRateFromLatest(p.latest))
      .filter((n): n is number => n != null)
    return {
      key,
      count: list.length,
      avg_views: avg(views),
      avg_likes: avg(likes),
      avg_shares: avg(shares),
      avg_saves: avg(saves),
      engagement_rate: avg(rates),
    }
  })

  rows.sort((a, b) => {
    const av = a.avg_views
    const bv = b.avg_views
    if (av == null && bv == null) return a.key.localeCompare(b.key)
    if (av == null) return 1
    if (bv == null) return -1
    if (bv !== av) return bv - av
    return a.key.localeCompare(b.key)
  })
  return rows
}

/**
 * Merge post.metadata with content_log: prefer metadata per field when present.
 * summary ← metadata.hook ?? log.summary; notes ← metadata.notes ?? log.notes.
 */
export function mergePostContentFields(
  metadata: Record<string, unknown> | null | undefined,
  log: {
    category?: string | null
    topic?: string | null
    summary?: string | null
    notes?: string | null
    blog_url?: string | null
  } | null,
): {
  category: string | null
  topic: string | null
  summary: string | null
  notes: string | null
  blog_url: string | null
  producer: string | null
  style: string | null
  series: string | null
  duration_sec: number | null
  tags: string[]
} {
  const m = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : null
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)
  const metaCategory = str(m?.category)
  const metaTopic = str(m?.topic)
  const metaHook = str(m?.hook)
  const metaNotes = str(m?.notes)
  const duration =
    typeof m?.duration_sec === 'number' && Number.isFinite(m.duration_sec) && m.duration_sec >= 0
      ? m.duration_sec
      : null
  const tags = Array.isArray(m?.tags)
    ? m!.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    : []

  return {
    category: metaCategory ?? log?.category ?? null,
    topic: metaTopic ?? log?.topic ?? null,
    summary: metaHook ?? log?.summary ?? null,
    notes: metaNotes ?? log?.notes ?? null,
    blog_url: log?.blog_url ?? null,
    producer: str(m?.producer),
    style: str(m?.style),
    series: str(m?.series),
    duration_sec: duration,
    tags,
  }
}
