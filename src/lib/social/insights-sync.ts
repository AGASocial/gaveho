/**
 * Sync Instagram media insights into gaveho_social_post_insights.
 *
 * Selection (documented choice):
 * - Published posts with a published_media_id
 * - Published in the last LOOKBACK_DAYS (90), OR never captured yet (no snapshot row)
 * - Never-captured preferred over lookback refresh when capping at MAX_POSTS_PER_ACCOUNT
 * - Latest snapshot `media_not_found` (Meta 24 or tight code-100 wording) is terminal:
 *   skip daily lookback re-fetch
 * - listPublishedPosts merges lookback + uncaptured RPC backfill (NOT EXISTS snapshot)
 * - Per-account concurrency capped at CONCURRENCY; Meta is not called again for an
 *   account after a fatal auth/permission error in that run (no placeholders for unattempted)
 * - Soft time budget (INSIGHTS_SYNC_TIME_BUDGET_MS) stops starting new Meta calls; partial summary
 * - Daily Instagram sync captures Stories before Reel/Image feed posts so live Stories near
 *   24 h expiry are not starved by feed work or a fatal feed error
 * - Lease renew mid-batches; renew failure stops Meta so the lock can expire cleanly
 * - After each run: purge snapshots older than INSIGHTS_RETENTION_DAYS (keep latest per post);
 *   purge failures are logged and non-fatal
 * - TikTok accounts: no API calls; insert skipped snapshots (token lacks video.list)
 * - YouTube accounts: videos.list?part=statistics (batch ≤50); non-fatal on failure
 * - After Instagram insights (same run / "Actualizar ahora"): backfill missing reel
 *   thumbnail_url from Graph thumbnail_url → Storage thumbnails/<post_id>.jpg (bounded,
 *   time-budget aware; failures are non-fatal and do not fail the sync)
 */
import { MetaApiError, type ApiHost } from './instagram'
import { decryptToken } from './crypto'
import {
  EmptyStoryInsightsError,
  fetchInstagramMediaInsights,
  fetchInstagramMediaThumbnailUrl,
  isClearInsightsPermissionLoss,
  isInsufficientStoryViewersError,
  isMetaMediaNotFoundMessage,
  storyInsightsHasParsedMetrics,
  type InsightsFetchOptions,
  type InstagramInsights,
} from './instagram-insights'
import { storeReelThumbnailFromUrl } from './media'
import {
  MAX_THUMBNAIL_BACKFILL_PER_ACCOUNT,
  THUMBNAIL_UNAVAILABLE_MARKER,
  selectPostsForThumbnailBackfill,
  type ThumbnailBackfillPost,
} from './post-thumbnails'
import { isUndefinedColumnError } from '@/lib/supabase-errors'
import { supabaseAdmin } from '@/lib/supabase'

/** Post columns including thumbnail_url (migration may not be applied yet). */
export const SYNC_POST_COLS_WITH_THUMB =
  'id,account_id,platform,media_type,published_media_id,published_at,published_permalink,thumbnail_url,story_metrics_finalized_at'
/** Fallback select when story_metrics_finalized_at is not migrated yet. */
export const SYNC_POST_COLS_WITH_THUMB_NO_STORY =
  'id,account_id,platform,media_type,published_media_id,published_at,published_permalink,thumbnail_url'
/** Fallback select when thumbnail_url column is missing. */
export const SYNC_POST_COLS_NO_THUMB =
  'id,account_id,platform,media_type,published_media_id,published_at,published_permalink'

export const STORY_INSIGHT_COLUMNS = [
  'replies',
  'navigation',
  'taps_forward',
  'taps_back',
  'exits',
  'swipe_forward',
  'follows',
  'profile_visits',
] as const

/**
 * Scan unfinalized published Instagram Stories each pre-24h capture tick.
 * Wider than the Meta fetch cap so 'wait' rows cannot starve Stories near 24 h expiry.
 */
export const STORY_SCAN_LIMIT = 100
/**
 * Bound expired unfinalized Stories appended after the live scan so backlog
 * cannot fill STORY_SCAN_LIMIT and starve live Stories.
 */
export const STORY_EXPIRED_SCAN_LIMIT = 25
/** Bound actual Meta Graph fetches per publisher tick. */
export const STORY_META_FETCH_LIMIT = 15
/** Alias kept for existing imports; capture now scans STORY_SCAN_LIMIT rows. */
export const STORY_SYNC_LIMIT = STORY_SCAN_LIMIT
/** Story capture shares the insights-sync lock with a short lease (capture is capped at ≤45s). */
export const STORY_CAPTURE_LOCK_LEASE_SECONDS = 60
/** Do not start a Story Graph fetch unless this much capture budget remains. */
export const STORY_FETCH_MIN_REMAINING_MS = 8_000
/** Stop the Story capture loop when remaining budget drops below this. */
export const STORY_STOP_REMAINING_MS = 4_000
export const STORY_LIFETIME_MS = 24 * 60 * 60 * 1000
export const STORY_FINALIZE_AFTER_MS = (24 * 60 + 30) * 60 * 1000
const STORY_AGE_30M_MS = 30 * 60 * 1000
const STORY_AGE_20H_MS = 20 * 60 * 60 * 1000
const STORY_AGE_23H45M_MS = (23 * 60 + 45) * 60 * 1000
const STORY_CAPTURE_EVERY_2H_MS = 2 * 60 * 60 * 1000
/** Last live poll interval so a Story captured ~23h30 still syncs before Meta drops metrics at 24h. */
const STORY_LAST_LIVE_CAPTURE_MS = 12 * 60 * 1000

/**
 * Merge lookback / uncaptured / missing-thumbs rows by id.
 * Prefer a non-null thumbnail_url so the uncaptured RPC (no thumb field) cannot
 * clobber a lookback row that already has a stored thumb.
 */
export function mergePublishedPostRows(
  rows: Array<Partial<SyncPost> & Pick<SyncPost, 'id'>>,
): SyncPost[] {
  const byId = new Map<string, SyncPost>()
  for (const row of rows) {
    const next: SyncPost = {
      id: row.id,
      account_id: row.account_id ?? '',
      platform: row.platform ?? 'instagram',
      media_type: row.media_type ?? 'reel',
      published_media_id: row.published_media_id ?? null,
      published_at: row.published_at ?? null,
      published_permalink: row.published_permalink ?? null,
      thumbnail_url: row.thumbnail_url ?? null,
      story_metrics_finalized_at: row.story_metrics_finalized_at ?? null,
    }
    const prev = byId.get(row.id)
    if (!prev) {
      byId.set(row.id, next)
      continue
    }
    byId.set(row.id, {
      ...prev,
      ...next,
      // Keep whichever side already has a durable thumb / skip marker.
      thumbnail_url: next.thumbnail_url ?? prev.thumbnail_url ?? null,
      story_metrics_finalized_at:
        next.story_metrics_finalized_at ?? prev.story_metrics_finalized_at ?? null,
    })
  }
  return [...byId.values()]
}

export { isMetaMediaNotFoundMessage }

export const LOOKBACK_DAYS = 90
export const CONCURRENCY = 3
export const MAX_POSTS_PER_ACCOUNT = 80
/** Soft ceiling under route maxDuration=300: stop starting new Meta calls after this. */
export const INSIGHTS_SYNC_TIME_BUDGET_MS = 240_000
/** Daily cron invocation ceiling: 25s under maxDuration=300 for wrap-up. */
export const INSIGHTS_SYNC_INVOCATION_CEILING_MS = 275_000
/** Reserve this much of the invocation ceiling for inserts, purge, and lease release. */
export const INSIGHTS_SYNC_WRAP_UP_MS = 10_000
/** Floor for a shortened invocation-aware Meta budget. */
export const INSIGHTS_SYNC_MIN_BUDGET_MS = 15_000
/** Stop cron lock retries when less than this remains before the invocation deadline. */
export const INSIGHTS_SYNC_RETRY_MIN_REMAINING_MS = 30_000

export type InsightsSyncDeadlineOpts = {
  deadlineMs?: number
  maxDurationMs?: number
}

/** Effective Meta budget after the lock is held, capped to the invocation ceiling. */
export function insightsSyncBudgetForInvocation(
  invocationDeadlineMs: number | undefined,
  nowMs = Date.now(),
): number {
  if (invocationDeadlineMs == null) return INSIGHTS_SYNC_TIME_BUDGET_MS
  return Math.min(
    INSIGHTS_SYNC_TIME_BUDGET_MS,
    Math.max(INSIGHTS_SYNC_MIN_BUDGET_MS, invocationDeadlineMs - nowMs - INSIGHTS_SYNC_WRAP_UP_MS),
  )
}

function invocationDeadlineFromOpts(opts?: InsightsSyncDeadlineOpts): number | undefined {
  return opts?.deadlineMs ?? opts?.maxDurationMs
}

/** Renew the sync lease every N Meta batches inside a single account run. */
export const LEASE_RENEW_EVERY_BATCHES = 3
/** Keep snapshots newer than this; always retain the latest row per post. */
export const INSIGHTS_RETENTION_DAYS = 365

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

/** Latest-snapshot error codes that must not burn Meta quota on daily lookback refresh. */
export const TERMINAL_INSIGHTS_ERROR_CODES: ReadonlySet<InsightsErrorCode> = new Set([
  'media_not_found',
])

/** Presence of prior snapshots for selection (captured + terminal skip set). */
export type SnapshotPresence = {
  captured: Set<string>
  /** Latest snapshot is terminal (e.g. media_not_found) — skip lookback re-fetch. */
  terminal: Set<string>
  /** Posts that already have at least one status='ok' snapshot (Story preservation). */
  ok?: Set<string>
}

export type InsightsSnapshotInsert = {
  post_id: string
  account_id: string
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
  replies?: number | null
  navigation?: number | null
  taps_forward?: number | null
  taps_back?: number | null
  exits?: number | null
  swipe_forward?: number | null
  follows?: number | null
  profile_visits?: number | null
  raw: InstagramInsights['metrics'] | null
}

export type AccountSyncSummary = {
  username: string
  ok: number
  errors: number
  skipped: number
  error_code?: InsightsErrorCode
}

export type SyncSummary = {
  accounts: AccountSyncSummary[]
  inserted: number
  /** True when the run stopped early (time budget or lease lost) with partial results. */
  partial?: boolean
  stop_reason?: 'time_budget' | 'lease_lost'
}

export type SyncAccount = {
  id: string
  platform: string
  username: string | null
  label: string
  api_host: ApiHost | 'tiktok' | 'youtube'
  access_token_encrypted: string
  is_active: boolean
}

export type SyncPost = {
  id: string
  account_id: string
  platform: string
  media_type: string
  published_media_id: string | null
  published_at: string | null
  published_permalink: string | null
  /** Stable Storage URL for reel cover frames; null until backfilled. */
  thumbnail_url: string | null
  /** Set when Story metrics are frozen after the 24 h window. */
  story_metrics_finalized_at?: string | null
}

export type ContentLogRow = {
  id: string
  topic: string | null
  category: string | null
  summary: string | null
  notes: string | null
  instagram_url: string | null
  blog_url: string | null
}

export type ClassifiedInsightsError = {
  error_code: InsightsErrorCode
  error_message: string
  /** Stop further Meta calls for this account in the current run. */
  fatal: boolean
}

/** Meta rate-limit / throttle codes — stop further calls for this account in the run. */
const META_RATE_LIMIT_CODES = new Set([4, 17, 32, 613])

/** True when fetch was aborted / timed out (AbortSignal.timeout). Non-fatal per post. */
export function isAbortOrTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === 'TimeoutError' || error.name === 'AbortError'
}

/** Sanitize Meta / load errors into stable codes. Never includes raw secrets or tokens. */
export function classifyInsightsError(error: unknown): ClassifiedInsightsError {
  if (isAbortOrTimeoutError(error)) {
    return {
      error_code: 'meta_error',
      error_message: 'La solicitud de insights a Instagram agotó el tiempo de espera.',
      fatal: false,
    }
  }
  if (error instanceof MetaApiError) {
    if (error.code === 190) {
      return {
        error_code: 'token_expired',
        error_message: 'El token de acceso de Instagram expiró o no es válido.',
        fatal: true,
      }
    }
    // Rate limits: stop hammering Meta for the rest of this account run.
    if (META_RATE_LIMIT_CODES.has(error.code)) {
      return {
        error_code: 'rate_limited',
        error_message: 'Límite de solicitudes de Instagram alcanzado; se pausó esta cuenta.',
        fatal: true,
      }
    }
    if (isInsufficientStoryViewersError(error)) {
      return {
        error_code: 'story_insufficient_viewers',
        error_message: 'La historia tiene menos de 5 vistas; Instagram aún no muestra insights.',
        fatal: false,
      }
    }
    // Graph 10 / 200 first: clear permission loss is fatal; never media_not_found.
    if (error.code === 10 || error.code === 200) {
      if (isClearInsightsPermissionLoss(error.message, error.subcode)) {
        return {
          error_code: 'missing_permission',
          error_message:
            'Falta el permiso de insights (instagram_business_manage_insights).',
          fatal: true,
        }
      }
      return {
        error_code: 'meta_error',
        error_message: 'La solicitud de insights a Instagram falló.',
        fatal: false,
      }
    }
    // media_not_found only for Meta 24 / tight 100 (never 1/10/200 or bare "object with id").
    if (
      error.code === 24 ||
      (error.code === 100 && isMetaMediaNotFoundMessage(error.message))
    ) {
      return {
        error_code: 'media_not_found',
        error_message: 'El medio publicado no está disponible en Instagram.',
        fatal: false,
      }
    }
    return {
      error_code: 'meta_error',
      error_message: 'La solicitud de insights a Instagram falló.',
      fatal: false,
    }
  }
  return {
    error_code: 'meta_error',
    error_message: 'No se pudieron obtener los insights.',
    fatal: false,
  }
}

export function mapMetricsToSnapshot(
  postId: string,
  accountId: string,
  insights: InstagramInsights,
): InsightsSnapshotInsert {
  const m = insights.metrics
  return {
    post_id: postId,
    account_id: accountId,
    status: 'ok',
    error_code: null,
    error_message: null,
    views: m.views ?? null,
    reach: m.reach ?? null,
    likes: m.likes ?? null,
    comments: m.comments ?? null,
    saved: m.saved ?? null,
    shares: m.shares ?? null,
    total_interactions: m.total_interactions ?? null,
    avg_watch_time_ms: m.ig_reels_avg_watch_time ?? null,
    video_view_total_time_ms: m.ig_reels_video_view_total_time ?? null,
    replies: m.replies ?? null,
    navigation: m.navigation ?? null,
    taps_forward: m.taps_forward ?? null,
    taps_back: m.taps_back ?? null,
    exits: m.exits ?? null,
    swipe_forward: m.swipe_forward ?? null,
    follows: m.follows ?? null,
    profile_visits: m.profile_visits ?? null,
    raw: m,
  }
}

export function errorSnapshot(
  postId: string,
  accountId: string,
  classified: ClassifiedInsightsError,
): InsightsSnapshotInsert {
  return {
    post_id: postId,
    account_id: accountId,
    status: 'error',
    error_code: classified.error_code,
    error_message: classified.error_message,
    views: null,
    reach: null,
    likes: null,
    comments: null,
    saved: null,
    shares: null,
    total_interactions: null,
    avg_watch_time_ms: null,
    video_view_total_time_ms: null,
    replies: null,
    navigation: null,
    taps_forward: null,
    taps_back: null,
    exits: null,
    swipe_forward: null,
    follows: null,
    profile_visits: null,
    raw: null,
  }
}

export function skippedTikTokSnapshot(postId: string, accountId: string): InsightsSnapshotInsert {
  return {
    post_id: postId,
    account_id: accountId,
    status: 'skipped',
    error_code: 'unsupported_platform',
    error_message:
      'Estadísticas de TikTok no disponibles (el token no incluye el permiso video.list).',
    views: null,
    reach: null,
    likes: null,
    comments: null,
    saved: null,
    shares: null,
    total_interactions: null,
    avg_watch_time_ms: null,
    video_view_total_time_ms: null,
    replies: null,
    navigation: null,
    taps_forward: null,
    taps_back: null,
    exits: null,
    swipe_forward: null,
    follows: null,
    profile_visits: null,
    raw: null,
  }
}

export function skippedStorySnapshot(
  postId: string,
  accountId: string,
  errorCode: 'story_expired' | 'story_insufficient_viewers',
): InsightsSnapshotInsert {
  return {
    post_id: postId,
    account_id: accountId,
    status: 'skipped',
    error_code: errorCode,
    error_message:
      errorCode === 'story_expired'
        ? 'La historia expiró antes de capturar métricas.'
        : 'La historia tiene menos de 5 vistas; Instagram aún no muestra insights.',
    views: null,
    reach: null,
    likes: null,
    comments: null,
    saved: null,
    shares: null,
    total_interactions: null,
    avg_watch_time_ms: null,
    video_view_total_time_ms: null,
    replies: null,
    navigation: null,
    taps_forward: null,
    taps_back: null,
    exits: null,
    swipe_forward: null,
    follows: null,
    profile_visits: null,
    raw: null,
  }
}

/** Never insert a newer error/skipped Story row over a prior ok snapshot (any status='ok' row). */
export function shouldInsertStoryFailureSnapshot(hasOkSnapshot: boolean): boolean {
  return !hasOkSnapshot
}

/** Bound Story ok existence checks so PostgREST max_rows cannot hide a later post. */
export const STORY_OK_LOOKUP_CONCURRENCY = 8

/**
 * Story ids whose latest-view row is not status='ok'. A newer error/skipped snapshot
 * must not decide Story ok presence; callers re-check the base table for these ids.
 */
export function storyIdsNeedingBaseTableOkLookup(
  postIds: string[],
  storyIds: ReadonlySet<string>,
  latestOk: ReadonlySet<string>,
): string[] {
  return postIds.filter((id) => storyIds.has(id) && !latestOk.has(id))
}

/** Run a bounded per-Story status='ok' existence check; returns ids that have any ok row. */
export async function lookupStoryIdsWithOkSnapshot(
  storyIds: string[],
  hasOkSnapshot: (postId: string) => Promise<boolean>,
  concurrency = STORY_OK_LOOKUP_CONCURRENCY,
): Promise<Set<string>> {
  const found = new Set<string>()
  if (!storyIds.length) return found
  const flags = await mapPool(storyIds, Math.max(1, concurrency), (id) => hasOkSnapshot(id))
  for (let i = 0; i < storyIds.length; i++) {
    if (flags[i]) found.add(storyIds[i])
  }
  return found
}

export type StoryOkSnapshotMetrics = {
  views: number | null
  reach: number | null
  replies?: number | null
  shares?: number | null
  total_interactions?: number | null
  navigation?: number | null
  taps_forward: number | null
  taps_back: number | null
  exits: number | null
  swipe_forward: number | null
  follows?: number | null
  profile_visits?: number | null
  raw?: InstagramInsights['metrics'] | null
}

/** Story metric columns preserved per field when a later capture omits them. */
export const STORY_OK_METRIC_COLUMNS = [
  'views',
  'reach',
  'replies',
  'shares',
  'total_interactions',
  'navigation',
  'taps_forward',
  'taps_back',
  'exits',
  'swipe_forward',
  'follows',
  'profile_visits',
] as const

const STORY_BREAKDOWN_KEYS = ['taps_forward', 'taps_back', 'exits', 'swipe_forward'] as const

type StoryBreakdownFields = {
  taps_forward?: number | null
  taps_back?: number | null
  exits?: number | null
  swipe_forward?: number | null
}

export function storyBreakdownAllMissing(row: StoryBreakdownFields): boolean {
  return STORY_BREAKDOWN_KEYS.every((key) => row[key] == null)
}

export function storyBreakdownHasValues(row: StoryBreakdownFields): boolean {
  return STORY_BREAKDOWN_KEYS.some((key) => row[key] != null)
}

/**
 * Preserve prior ok Story metrics when a later capture is partial.
 * Returns null when the new row would replace non-null views/reach with nulls.
 * Every Story metric column is merged independently: a null next value keeps the prior value.
 */
export function preservePriorStoryOkSnapshot(
  next: InsightsSnapshotInsert,
  prior: StoryOkSnapshotMetrics | null,
): InsightsSnapshotInsert | null {
  if (!prior || next.status !== 'ok') return next
  if (next.views == null && next.reach == null && (prior.views != null || prior.reach != null)) {
    return null
  }
  const merged: InsightsSnapshotInsert = { ...next }
  let preserved = false
  for (const col of STORY_OK_METRIC_COLUMNS) {
    const nextVal = merged[col]
    const priorVal = prior[col]
    if (nextVal == null && priorVal != null) {
      merged[col] = priorVal
      preserved = true
    }
  }
  if (preserved && merged.raw) {
    const raw = { ...merged.raw }
    for (const col of STORY_OK_METRIC_COLUMNS) {
      if (raw[col] == null && prior[col] != null) {
        raw[col] = prior[col] ?? undefined
      }
    }
    merged.raw = raw
  }
  return merged
}

/** Rebuild a status='ok' Story snapshot from a prior ok row so latest-view metrics reappear. */
export function copyStoryOkSnapshot(
  postId: string,
  accountId: string,
  prior: StoryOkSnapshotMetrics,
): InsightsSnapshotInsert {
  return {
    post_id: postId,
    account_id: accountId,
    status: 'ok',
    error_code: null,
    error_message: null,
    views: prior.views ?? null,
    reach: prior.reach ?? null,
    likes: null,
    comments: null,
    saved: null,
    shares: prior.shares ?? null,
    total_interactions: prior.total_interactions ?? null,
    avg_watch_time_ms: null,
    video_view_total_time_ms: null,
    replies: prior.replies ?? null,
    navigation: prior.navigation ?? null,
    taps_forward: prior.taps_forward ?? null,
    taps_back: prior.taps_back ?? null,
    exits: prior.exits ?? null,
    swipe_forward: prior.swipe_forward ?? null,
    follows: prior.follows ?? null,
    profile_visits: prior.profile_visits ?? null,
    raw: prior.raw ?? null,
  }
}

/**
 * If the latest Story row is not ok but an older ok snapshot exists, insert a copy of
 * that ok row so DISTINCT ON latest is restored. Never calls Meta.
 * Throws on lookup/insert failure so callers leave the Story unfinalized.
 */
export async function repairShadowedStoryOkSnapshot(opts: {
  postId: string
  accountId: string
  loadLatestSnapshot?: (postId: string) => Promise<StoryLatestSnapshot | null>
  loadLatestOkSnapshot?: (postId: string) => Promise<StoryOkSnapshotMetrics | null>
  insertSnapshots: (rows: InsightsSnapshotInsert[]) => Promise<number>
}): Promise<boolean> {
  if (!opts.loadLatestSnapshot || !opts.loadLatestOkSnapshot) return false
  const latest = await opts.loadLatestSnapshot(opts.postId)
  if (latest?.status === 'ok') return false
  const prior = await opts.loadLatestOkSnapshot(opts.postId)
  if (!prior) return false
  await opts.insertSnapshots([copyStoryOkSnapshot(opts.postId, opts.accountId, prior)])
  return true
}

/** Fail closed: a lookup error must never be treated as "no ok snapshot". */
export function interpretHasOkSnapshotQuery(
  error: { message?: string } | null,
  data: Array<{ id?: string }> | null,
): boolean {
  if (error) {
    throw new Error('Could not check existing ok insights snapshot.')
  }
  return (data?.length ?? 0) > 0
}

/** Per-Story Graph timeout: cap 7s, leaving 1.5s of deadline margin. Never negative. */
export function storyGraphRequestTimeoutMs(deadlineMs: number, now = Date.now()): number {
  return Math.max(0, Math.min(7_000, deadlineMs - now - 1_500))
}

/** Skip a Story Graph fetch when the remaining timeout cannot cover the 1.5s margin. */
export const STORY_GRAPH_MIN_TIMEOUT_MS = 1_500

/** True when a Story Graph payload has no parsed numeric metrics. */
export function isEmptyStoryInsightsPayload(
  insights: InstagramInsights | null | undefined,
): boolean {
  if (!insights) return true
  return !storyInsightsHasParsedMetrics(insights.metrics)
}

export function isEmptyStoryInsightsError(error: unknown): boolean {
  return error instanceof EmptyStoryInsightsError
}

/**
 * After a Story Graph failure, freeze metrics only for gone media or after 24 h 30 m.
 * Empty payloads and other transient errors stay unfinalized during the 24 h–24 h 30 m
 * grace window so the next tick can retry. Only media_not_found finalizes early.
 */
export function shouldFinalizeStoryAfterFetchFailure(input: {
  ageMs: number
  error: unknown
  errorCode: InsightsErrorCode
}): boolean {
  if (input.errorCode === 'media_not_found') return true
  return Number.isFinite(input.ageMs) && input.ageMs >= STORY_FINALIZE_AFTER_MS
}

export type StoryLatestSnapshot = {
  captured_at: string
  status?: string | null
}

export type StorySyncAction =
  | 'skip_finalized'
  | 'skip_no_media_id'
  | 'wait'
  | 'sync'
  | 'final_sync'
  | 'finalize'

/**
 * Pre-24h Story capture cadence. Pure / unit-tested.
 * Never returns `finalize` while age < 24 h. Between 23 h 45 m and 24 h the last
 * live poll uses a 12 min interval (`final_sync` / `wait`). After 24 h, `finalize`
 * still goes through the ok-snapshot preservation / grace-window fetch rules.
 */
export function classifyStorySyncAction(input: {
  publishedAt: string | null
  publishedMediaId: string | null
  latestSnapshot: StoryLatestSnapshot | null
  finalizedAt: string | null
  now: Date
  force: boolean
}): StorySyncAction {
  if (input.finalizedAt) return 'skip_finalized'
  if (!input.publishedMediaId) return 'skip_no_media_id'
  if (!input.publishedAt) return 'wait'

  const publishedMs = Date.parse(input.publishedAt)
  const age = input.now.getTime() - publishedMs
  if (!Number.isFinite(publishedMs) || !Number.isFinite(age)) return 'wait'
  const capturedAt = input.latestSnapshot?.captured_at
    ? new Date(input.latestSnapshot.captured_at).getTime()
    : null
  const msSinceCapture = capturedAt != null && Number.isFinite(capturedAt)
    ? input.now.getTime() - capturedAt
    : null
  const due = (minIntervalMs: number) =>
    !input.latestSnapshot ||
    msSinceCapture == null ||
    msSinceCapture >= minIntervalMs ||
    input.force

  if (age < STORY_AGE_30M_MS) return input.force ? 'sync' : 'wait'
  if (age < STORY_AGE_20H_MS) return due(STORY_CAPTURE_EVERY_2H_MS) ? 'sync' : 'wait'
  if (age < STORY_AGE_23H45M_MS) return due(STORY_AGE_30M_MS) ? 'sync' : 'wait'
  // 23 h 45 m – 24 h: never finalize. Poll again if last capture is >= 12 min (or missing) or force.
  if (age < STORY_LIFETIME_MS) return due(STORY_LAST_LIVE_CAPTURE_MS) ? 'final_sync' : 'wait'
  if (age < STORY_FINALIZE_AFTER_MS) return due(STORY_AGE_30M_MS) ? 'final_sync' : 'finalize'
  return 'finalize'
}

export function stripStoryInsightColumns<T extends Record<string, unknown>>(row: T): T {
  const next = { ...row }
  for (const col of STORY_INSIGHT_COLUMNS) {
    delete next[col]
  }
  return next
}

/** Strip www, trailing slash, and query/hash so permalinks match content-log URLs.
 * Host is lowercased; path case is preserved (Instagram shortcodes are case-sensitive). */
export function normalizePermalink(url: string | null | undefined): string | null {
  if (!url) return null
  try {
    const u = new URL(url.trim())
    u.hash = ''
    u.search = ''
    let host = u.hostname.toLowerCase()
    if (host.startsWith('www.')) host = host.slice(4)
    let path = u.pathname
    if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1)
    // Instagram: join on host + short-code path only (/reel|/p|/tv|/stories/…).
    if (host === 'instagram.com' || host.endsWith('.instagram.com')) {
      return `https://instagram.com${path}`
    }
    const port = u.port ? `:${u.port}` : ''
    return `${u.protocol}//${host}${port}${path}`
  } catch {
    // Fallback: drop query/hash/trailing slash; lowercase scheme+host only when recognizable.
    const trimmed = url.trim().replace(/\/+$/, '').split('?')[0].split('#')[0]
    const m = trimmed.match(/^(https?:\/\/)(www\.)?([^/]+)(.*)$/i)
    if (!m) return trimmed || null
    const host = m[3].toLowerCase()
    return `https://${host}${m[4] ?? ''}` || null
  }
}

export function matchContentLog(
  permalink: string | null | undefined,
  logs: ContentLogRow[],
): ContentLogRow | null {
  const key = normalizePermalink(permalink)
  if (!key) return null
  for (const log of logs) {
    if (normalizePermalink(log.instagram_url) === key) return log
  }
  return null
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

type Aggregateable = {
  key: string
  views: number | null
  reach: number | null
  likes: number | null
  comments: number | null
  saved: number | null
  shares: number | null
  total_interactions: number | null
}

function avg(nums: number[]): number | null {
  if (!nums.length) return null
  return Math.round(nums.reduce((a, b) => a + b, 0) / nums.length)
}

export function averageMetricsByKey(rows: Aggregateable[]): MetricAverages[] {
  const groups = new Map<string, Aggregateable[]>()
  for (const row of rows) {
    const list = groups.get(row.key) ?? []
    list.push(row)
    groups.set(row.key, list)
  }
  return [...groups.entries()]
    .map(([key, list]) => ({
      key,
      count: list.length,
      views: avg(list.map((r) => r.views).filter((n): n is number => n != null)),
      reach: avg(list.map((r) => r.reach).filter((n): n is number => n != null)),
      likes: avg(list.map((r) => r.likes).filter((n): n is number => n != null)),
      comments: avg(list.map((r) => r.comments).filter((n): n is number => n != null)),
      saved: avg(list.map((r) => r.saved).filter((n): n is number => n != null)),
      shares: avg(list.map((r) => r.shares).filter((n): n is number => n != null)),
      total_interactions: avg(
        list.map((r) => r.total_interactions).filter((n): n is number => n != null),
      ),
    }))
    .sort((a, b) => a.key.localeCompare(b.key))
}

export function topByViews<T extends { views: number | null }>(rows: T[], limit = 5): T[] {
  return [...rows]
    .filter((r) => r.views != null)
    .sort((a, b) => (b.views ?? 0) - (a.views ?? 0))
    .slice(0, limit)
}

export function accountDisplayName(account: Pick<SyncAccount, 'username' | 'label'>): string {
  return account.username ? `@${account.username}` : account.label
}

export function bannerMessageForAccountError(
  username: string,
  errorCode: InsightsErrorCode | null | undefined,
): string | null {
  const handle = username.startsWith('@') ? username : `@${username}`
  switch (errorCode) {
    case 'token_expired':
      return `El token de ${handle} expiró`
    case 'missing_permission':
      return `Falta el permiso de insights (instagram_business_manage_insights) en ${handle}`
    case 'rate_limited':
      return `Límite de solicitudes de Instagram en ${handle}; se pausó la sincronización`
    case 'unsupported_platform':
      return 'TikTok: estadísticas no disponibles (falta el permiso video.list)'
    case 'youtube_error':
      return `Error al sincronizar estadísticas de YouTube en ${handle}`
    default:
      return null
  }
}

/** Prefer actionable account-level codes over chronologically latest noise. */
export const BANNER_ERROR_PRIORITY: InsightsErrorCode[] = [
  'token_expired',
  'missing_permission',
  'rate_limited',
  'unsupported_platform',
  'youtube_error',
]

export function pickActionableAccountError<
  T extends { captured_at: string; status: string; error_code: InsightsErrorCode | null },
>(snapshots: T[]): T | null {
  const errors = snapshots.filter((s) => s.status === 'error' || s.status === 'skipped')
  if (!errors.length) return null
  const byTimeDesc = (a: T, b: T) =>
    new Date(b.captured_at).getTime() - new Date(a.captured_at).getTime()
  for (const code of BANNER_ERROR_PRIORITY) {
    const matches = errors.filter((s) => s.error_code === code)
    if (matches.length) {
      matches.sort(byTimeDesc)
      return matches[0]
    }
  }
  errors.sort(byTimeDesc)
  return errors[0]
}

/** Run async work over items with a fixed concurrency limit. */
export async function mapPool<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(concurrency, items.length) || 0 }, async () => {
    while (true) {
      const i = next++
      if (i >= items.length) return
      results[i] = await fn(items[i], i)
    }
  })
  await Promise.all(workers)
  return results
}

export type InsightsSyncDeps = {
  listActiveAccounts: () => Promise<SyncAccount[]>
  listPublishedPosts: (accountId: string) => Promise<SyncPost[]>
  listPostIdsWithSnapshots: (postIds: string[]) => Promise<SnapshotPresence>
  insertSnapshots: (rows: InsightsSnapshotInsert[]) => Promise<number>
  fetchInsights: (
    account: SyncAccount,
    token: string,
    post: SyncPost,
    opts?: InsightsFetchOptions,
  ) => Promise<InstagramInsights>
  decrypt: (encrypted: string) => string
  /**
   * Graph media-object thumbnail_url (expires). Optional in tests; production wires Meta.
   */
  fetchMediaThumbnailUrl?: (
    account: SyncAccount,
    token: string,
    mediaId: string,
  ) => Promise<string | null>
  /**
   * Copy a remote thumbnail into Storage and persist post.thumbnail_url.
   * Optional in tests; failures must not fail the sync.
   */
  storePostThumbnail?: (postId: string, sourceUrl: string) => Promise<string>
  /**
   * Persist a terminal skip when Graph returns no thumbnail_url (avoid infinite retries).
   * Optional; failures are soft.
   */
  markThumbnailSkipped?: (postId: string) => Promise<void>
  /**
   * Extend the sync lease (between accounts and mid-batches).
   * Must throw (or reject) when renew fails so the run can stop cleanly.
   */
  renewLease?: () => Promise<void>
  /**
   * Delete snapshots older than INSIGHTS_RETENTION_DAYS except the latest per post.
   * Called once at end of sync; failures must not fail the run.
   */
  purgeOldSnapshots?: () => Promise<number>
  /** True when the post already has at least one status='ok' snapshot. Must throw on DB error. */
  hasOkSnapshot?: (postId: string) => Promise<boolean>
  /** Latest status='ok' Story metrics, used to preserve core/breakdown values. */
  loadLatestOkSnapshot?: (postId: string) => Promise<StoryOkSnapshotMetrics | null>
  /** Latest snapshot row for a Story (status used to detect shadowed ok metrics). */
  loadLatestSnapshot?: (postId: string) => Promise<StoryLatestSnapshot | null>
  /** Stamp story_metrics_finalized_at so capture jobs stop polling Meta. */
  finalizeStoryMetrics?: (postId: string) => Promise<void>
  now?: () => Date
  /** Absolute deadline; defaults to now + INSIGHTS_SYNC_TIME_BUDGET_MS. */
  deadlineAt?: Date
  lookbackDays?: number
  concurrency?: number
  maxPostsPerAccount?: number
  maxThumbnailBackfillPerAccount?: number
}

/** Thrown inside an account sync when the lease cannot be renewed. */
export class InsightsSyncLeaseLostError extends Error {
  constructor(message = 'insights sync lease lost') {
    super(message)
    this.name = 'InsightsSyncLeaseLostError'
  }
}

/**
 * Posts eligible for a sync pass.
 * Instagram: never-captured OR published within lookback (time series).
 * Never-captured sorts ahead of lookback refresh so the cap cannot starve backfill.
 * TikTok (`onlyUncaptured`): only posts with no snapshot yet (avoid daily skipped re-inserts).
 */
export function selectPostsForSync(
  posts: SyncPost[],
  alreadyCaptured: Set<string>,
  now: Date,
  lookbackDays: number,
  maxPosts: number,
  opts?: { onlyUncaptured?: boolean; terminalErrorPostIds?: Set<string> },
): SyncPost[] {
  const cutoff = now.getTime() - lookbackDays * 24 * 60 * 60 * 1000
  const onlyUncaptured = opts?.onlyUncaptured === true
  const terminal = opts?.terminalErrorPostIds
  const eligible = posts.filter((p) => {
    if (!p.published_media_id && p.platform === 'instagram') return false
    if (!alreadyCaptured.has(p.id)) return true
    if (onlyUncaptured) return false
    // Deleted / gone media: keep the terminal snapshot; do not re-hit Meta daily.
    if (terminal?.has(p.id)) return false
    // Already-captured posts with null published_at must not stay eligible forever.
    if (!p.published_at) return false
    return new Date(p.published_at).getTime() >= cutoff
  })
  eligible.sort((a, b) => {
    const aCaptured = alreadyCaptured.has(a.id) ? 1 : 0
    const bCaptured = alreadyCaptured.has(b.id) ? 1 : 0
    if (aCaptured !== bCaptured) return aCaptured - bCaptured
    const ta = a.published_at ? new Date(a.published_at).getTime() : 0
    const tb = b.published_at ? new Date(b.published_at).getTime() : 0
    return tb - ta
  })
  return eligible.slice(0, maxPosts)
}

/** Re-export for tests / callers that select thumbnail backfill candidates. */
export { selectPostsForThumbnailBackfill }

/**
 * Copy Graph thumbnail_url into Storage for reels missing thumbnail_url.
 * Non-fatal per post; fatal token/permission/rate-limit stops further Meta calls.
 * Respects the sync deadline; does not insert insight snapshots.
 */
async function backfillReelThumbnails(
  account: SyncAccount,
  token: string,
  posts: SyncPost[],
  deps: InsightsSyncDeps,
  opts: {
    concurrency: number
    maxThumbnails: number
    deadlineAt: Date
    renewEveryBatches: number
    /** When true, skip Meta entirely (account already hit a fatal insights error). */
    skipMeta: boolean
  },
): Promise<{ fatalCode?: InsightsErrorCode; stoppedEarly?: 'time_budget' | 'lease_lost' }> {
  if (opts.skipMeta || !deps.fetchMediaThumbnailUrl || !deps.storePostThumbnail) {
    return {}
  }
  const selected = selectPostsForThumbnailBackfill(
    posts as ThumbnailBackfillPost[],
    opts.maxThumbnails,
  )
  if (!selected.length) return {}

  let stop = false
  let fatalCode: InsightsErrorCode | undefined
  let stoppedEarly: 'time_budget' | 'lease_lost' | undefined
  let batchesCompleted = 0

  for (let i = 0; i < selected.length && !stop; i += opts.concurrency) {
    const clock = deps.now?.() ?? new Date()
    if (clock.getTime() >= opts.deadlineAt.getTime()) {
      stoppedEarly = 'time_budget'
      break
    }
    const batch = selected.slice(i, i + opts.concurrency)
    await mapPool(batch, opts.concurrency, async (post) => {
      if (stop) return
      try {
        const mediaId = post.published_media_id
        if (!mediaId) return
        const remoteUrl = await deps.fetchMediaThumbnailUrl!(account, token, mediaId)
        if (!remoteUrl) {
          // Graph permanently/currently has no thumb — mark so we do not retry every run.
          try {
            await deps.markThumbnailSkipped?.(post.id)
          } catch (markErr) {
            console.error(
              '[insights-sync] thumbnail skip marker failed:',
              post.id,
              markErr instanceof Error ? markErr.message : markErr,
            )
          }
          return
        }
        await deps.storePostThumbnail!(post.id, remoteUrl)
      } catch (err) {
        const classified = classifyInsightsError(err)
        if (classified.fatal) {
          stop = true
          fatalCode = classified.error_code
          return
        }
        // Soft failure (timeout, missing media, bad image): log and continue.
        console.error(
          '[insights-sync] thumbnail backfill skipped:',
          post.id,
          err instanceof Error ? err.message : err,
        )
      }
    })
    batchesCompleted++
    if (stop) break
    // Same cadence as insights batches so long CDN downloads keep the lease alive.
    if (
      deps.renewLease &&
      batchesCompleted % opts.renewEveryBatches === 0 &&
      i + opts.concurrency < selected.length
    ) {
      try {
        await deps.renewLease()
      } catch {
        stoppedEarly = 'lease_lost'
        break
      }
    }
  }

  return {
    ...(fatalCode ? { fatalCode } : {}),
    ...(stoppedEarly ? { stoppedEarly } : {}),
  }
}

export async function resolveHasOkSnapshot(
  postId: string,
  deps: InsightsSyncDeps,
  presence: SnapshotPresence,
): Promise<boolean> {
  if (deps.hasOkSnapshot) {
    // Fail closed: never fall back to false / latest-only presence on lookup error.
    // hasOkSnapshot must query the base table for any status='ok' row.
    return await deps.hasOkSnapshot(postId)
  }
  return presence.ok?.has(postId) === true
}

async function stampStoryFinalized(postId: string, deps: InsightsSyncDeps): Promise<void> {
  if (!deps.finalizeStoryMetrics) return
  try {
    await deps.finalizeStoryMetrics(postId)
  } catch (err) {
    console.error(
      '[insights-sync] story finalize failed:',
      postId,
      err instanceof Error ? err.message : err,
    )
  }
}

/**
 * Restore a shadowed ok Story snapshot, then stamp story_metrics_finalized_at.
 * Copy-insert failures leave the Story unfinalized for the next tick.
 * Stories that needed a new row are stamped when that row was inserted.
 * Stories that already had an ok snapshot (no insert) are stamped after confirming hasOk.
 */
async function finalizeStoriesAfterSuccessfulInsert(
  storyIds: string[],
  insertedRows: InsightsSnapshotInsert[],
  deps: InsightsSyncDeps,
  accountByStoryId: Map<string, string>,
): Promise<void> {
  if (!storyIds.length) return
  const insertedIds = new Set(insertedRows.map((row) => row.post_id))
  const seen = new Set<string>()
  for (const id of storyIds) {
    if (seen.has(id)) continue
    seen.add(id)
    const accountId = accountByStoryId.get(id)
    if (accountId) {
      try {
        await repairShadowedStoryOkSnapshot({
          postId: id,
          accountId,
          loadLatestSnapshot: deps.loadLatestSnapshot,
          loadLatestOkSnapshot: deps.loadLatestOkSnapshot,
          insertSnapshots: deps.insertSnapshots,
        })
      } catch (err) {
        console.error(
          '[insights-sync] shadowed Story ok snapshot repair failed; leaving unfinalized:',
          id,
          err instanceof Error ? err.message : err,
        )
        continue
      }
    }
    if (insertedIds.has(id)) {
      await stampStoryFinalized(id, deps)
      continue
    }
    try {
      const hasOk = deps.hasOkSnapshot ? await deps.hasOkSnapshot(id) : false
      if (hasOk) await stampStoryFinalized(id, deps)
    } catch (err) {
      console.error(
        '[insights-sync] story finalize hasOk recheck failed:',
        id,
        err instanceof Error ? err.message : err,
      )
    }
  }
}

type StoryProcessResult = {
  rows: InsightsSnapshotInsert[]
  finalizeIds: string[]
  ok: number
  errors: number
  skipped: number
  fatalCode?: InsightsErrorCode
  stoppedEarly?: 'time_budget' | 'lease_lost'
}

/**
 * Daily / "Actualizar ahora" Story pass:
 * finalized → skip; >=24 h 30 m → preserve ok snapshot and stamp without Meta;
 * 24 h–24 h 30 m → one Meta fetch, then finalize on success / gone / empty payload;
 * <24 h → fetch Story metrics.
 */
async function syncAccountStories(
  account: SyncAccount,
  token: string,
  stories: SyncPost[],
  deps: InsightsSyncDeps,
  opts: {
    now: Date
    deadlineAt: Date
    concurrency: number
    presence: SnapshotPresence
    skipMeta?: boolean
    nowFn?: () => Date
  },
): Promise<StoryProcessResult> {
  const rows: InsightsSnapshotInsert[] = []
  const finalizeIds: string[] = []
  let ok = 0
  let errors = 0
  let skipped = 0
  let fatalCode: InsightsErrorCode | undefined
  let stop = false
  let stoppedEarly: 'time_budget' | 'lease_lost' | undefined

  for (let i = 0; i < stories.length && !stop; i += opts.concurrency) {
    const clock = deps.now?.() ?? new Date()
    if (clock.getTime() >= opts.deadlineAt.getTime()) {
      stoppedEarly = 'time_budget'
      break
    }
    const batch = stories.slice(i, i + opts.concurrency)
    const batchResults = await mapPool(batch, opts.concurrency, async (post) => {
      if (stop) return null
      return processDailyStoryPost(account, token, post, deps, {
        now: opts.nowFn?.() ?? opts.now,
        skipMeta: opts.skipMeta,
        presence: opts.presence,
        deadlineAt: opts.deadlineAt,
      })
    })
    for (let j = 0; j < batchResults.length; j++) {
      const result = batchResults[j]
      if (!result) continue
      if (result.row) rows.push(result.row)
      if (result.finalizeAfterInsert) finalizeIds.push(batch[j].id)
      if (result.kind === 'ok') ok++
      else if (result.kind === 'error') errors++
      else if (result.kind === 'skipped') skipped++
      if (result.fatalCode) {
        stop = true
        fatalCode = result.fatalCode
      }
    }
  }

  return {
    rows,
    finalizeIds,
    ok,
    errors,
    skipped,
    ...(fatalCode ? { fatalCode } : {}),
    ...(stoppedEarly ? { stoppedEarly } : {}),
  }
}

async function processDailyStoryPost(
  account: SyncAccount,
  token: string,
  post: SyncPost,
  deps: InsightsSyncDeps,
  opts: { now: Date; skipMeta?: boolean; presence: SnapshotPresence; deadlineAt: Date },
): Promise<{
  row?: InsightsSnapshotInsert
  kind: 'ok' | 'error' | 'skipped' | 'none'
  fatalCode?: InsightsErrorCode
  /** Stamp story_metrics_finalized_at only after insertSnapshots succeeds. */
  finalizeAfterInsert?: boolean
} | null> {
  if (post.story_metrics_finalized_at) return { kind: 'none' }

  const publishedMs = post.published_at ? Date.parse(post.published_at) : NaN
  const age = Number.isFinite(publishedMs) ? opts.now.getTime() - publishedMs : 0
  const pastFinalize = Number.isFinite(publishedMs) && age >= STORY_FINALIZE_AFTER_MS
  const inGraceWindow =
    Number.isFinite(publishedMs) && age >= STORY_LIFETIME_MS && age < STORY_FINALIZE_AFTER_MS

  const lookupHasOk = async (): Promise<boolean | null> => {
    try {
      return await resolveHasOkSnapshot(post.id, deps, opts.presence)
    } catch (err) {
      console.error(
        '[insights-sync] ok snapshot lookup failed; skipping Story failure insert:',
        post.id,
        err instanceof Error ? err.message : err,
      )
      return null
    }
  }

  const finalizeWithoutNewMetrics = async (): Promise<{
    row?: InsightsSnapshotInsert
    kind: 'ok' | 'error' | 'skipped' | 'none'
    finalizeAfterInsert?: boolean
  } | null> => {
    const hasOk = await lookupHasOk()
    if (hasOk == null) return { kind: 'none' }
    if (hasOk) return { kind: 'none', finalizeAfterInsert: true }
    return {
      row: skippedStorySnapshot(post.id, account.id, 'story_expired'),
      kind: 'skipped',
      finalizeAfterInsert: true,
    }
  }

  if (!post.published_media_id) {
    if (pastFinalize) {
      const hasOk = await lookupHasOk()
      if (hasOk == null) return { kind: 'none' }
      if (!hasOk) {
        return {
          row: skippedStorySnapshot(post.id, account.id, 'story_expired'),
          kind: 'skipped',
          finalizeAfterInsert: true,
        }
      }
      return { kind: 'none', finalizeAfterInsert: true }
    }
    return { kind: 'none' }
  }

  // Unconditional expiry without Meta only after the 24 h 30 m grace window.
  if (pastFinalize) {
    return finalizeWithoutNewMetrics()
  }

  if (opts.skipMeta) return { kind: 'none' }

  try {
    const insights = await deps.fetchInsights(account, token, post, {
      deadlineMs: opts.deadlineAt.getTime(),
    })
    if (isEmptyStoryInsightsPayload(insights)) {
      throw new EmptyStoryInsightsError()
    }
    const row = mapMetricsToSnapshot(post.id, account.id, insights)
    let prior: StoryOkSnapshotMetrics | null = null
    if (deps.loadLatestOkSnapshot) {
      try {
        prior = await deps.loadLatestOkSnapshot(post.id)
      } catch (err) {
        console.error(
          '[insights-sync] prior ok Story snapshot lookup failed; skipping insert:',
          post.id,
          err instanceof Error ? err.message : err,
        )
        return { kind: 'none' }
      }
    }
    const merged = preservePriorStoryOkSnapshot(row, prior)
    if (!merged) {
      return inGraceWindow ? { kind: 'none', finalizeAfterInsert: true } : { kind: 'none' }
    }
    return {
      row: merged,
      kind: 'ok',
      ...(inGraceWindow ? { finalizeAfterInsert: true } : {}),
    }
  } catch (err) {
    const classified = classifyInsightsError(err)
    const hasOk = await lookupHasOk()
    if (hasOk == null) {
      return {
        kind: 'none',
        ...(classified.fatal ? { fatalCode: classified.error_code } : {}),
      }
    }

    if (classified.error_code === 'story_insufficient_viewers') {
      if (!shouldInsertStoryFailureSnapshot(hasOk)) return { kind: 'none' }
      return {
        row: skippedStorySnapshot(post.id, account.id, 'story_insufficient_viewers'),
        kind: 'skipped',
      }
    }

    if (
      shouldFinalizeStoryAfterFetchFailure({
        ageMs: age,
        error: err,
        errorCode: classified.error_code,
      })
    ) {
      if (hasOk) return { kind: 'none', finalizeAfterInsert: true }
      return {
        row: skippedStorySnapshot(post.id, account.id, 'story_expired'),
        kind: 'skipped',
        finalizeAfterInsert: true,
      }
    }

    if (!shouldInsertStoryFailureSnapshot(hasOk)) {
      return {
        kind: 'none',
        ...(classified.fatal ? { fatalCode: classified.error_code } : {}),
      }
    }
    return {
      row: errorSnapshot(post.id, account.id, classified),
      kind: 'error',
      ...(classified.fatal ? { fatalCode: classified.error_code } : {}),
    }
  }
}

/** Re-check ok snapshots immediately before insert so a concurrent capture cannot be shadowed. */
export async function dropShadowingStoryFailures(
  rows: InsightsSnapshotInsert[],
  storyIds: Set<string>,
  hasOkSnapshot?: (postId: string) => Promise<boolean>,
): Promise<InsightsSnapshotInsert[]> {
  if (!hasOkSnapshot || !storyIds.size) return rows
  const out: InsightsSnapshotInsert[] = []
  for (const row of rows) {
    if (row.status === 'ok' || !storyIds.has(row.post_id)) {
      out.push(row)
      continue
    }
    try {
      const hasOk = await hasOkSnapshot(row.post_id)
      if (!hasOk) out.push(row)
    } catch (err) {
      console.error(
        '[insights-sync] pre-insert ok snapshot recheck failed; dropping Story failure row:',
        row.post_id,
        err instanceof Error ? err.message : err,
      )
    }
  }
  return out
}

async function syncInstagramAccount(
  account: SyncAccount,
  deps: InsightsSyncDeps,
  opts: {
    lookbackDays: number
    concurrency: number
    maxPosts: number
    maxThumbnails: number
    now: Date
    deadlineAt: Date
    renewEveryBatches: number
  },
): Promise<{
  summary: AccountSyncSummary
  rows: InsightsSnapshotInsert[]
  storyFinalizeIds: string[]
  storyAccountById: Map<string, string>
  stoppedEarly?: 'time_budget' | 'lease_lost'
}> {
  const storyAccountById = new Map<string, string>()
  const username = accountDisplayName(account)
  const posts = await deps.listPublishedPosts(account.id)
  const storyPosts = posts.filter((p) => p.platform === 'instagram' && p.media_type === 'story')
  for (const story of storyPosts) storyAccountById.set(story.id, story.account_id)
  const feedPosts = posts.filter((p) => p.media_type !== 'story')
  const presence = await deps.listPostIdsWithSnapshots(posts.map((p) => p.id))
  const selected = selectPostsForSync(
    feedPosts,
    presence.captured,
    opts.now,
    opts.lookbackDays,
    opts.maxPosts,
    { terminalErrorPostIds: presence.terminal },
  )

  const pendingStories = storyPosts
    .filter((p) => !p.story_metrics_finalized_at)
    .slice()
    .sort((a, b) => {
      if (!a.published_at && !b.published_at) return 0
      if (!a.published_at) return 1
      if (!b.published_at) return -1
      return Date.parse(a.published_at) - Date.parse(b.published_at)
    })
  const needsToken =
    selected.length > 0 ||
    pendingStories.some((p) => Boolean(p.published_media_id)) ||
    selectPostsForThumbnailBackfill(feedPosts as ThumbnailBackfillPost[], opts.maxThumbnails).length > 0

  if (!needsToken) {
    if (!pendingStories.length) {
      return {
        summary: { username, ok: 0, errors: 0, skipped: 0 },
        rows: [],
        storyFinalizeIds: [],
        storyAccountById,
      }
    }
    const storyOnly = await syncAccountStories(account, '', pendingStories, deps, {
      now: opts.now,
      deadlineAt: opts.deadlineAt,
      concurrency: opts.concurrency,
      presence,
      skipMeta: true,
    })
    const storyIds = new Set(storyPosts.map((p) => p.id))
    const safeRows = await dropShadowingStoryFailures(storyOnly.rows, storyIds, deps.hasOkSnapshot)
    return {
      summary: {
        username,
        ok: storyOnly.ok,
        errors: storyOnly.errors,
        skipped: storyOnly.skipped,
      },
      rows: safeRows,
      storyFinalizeIds: storyOnly.finalizeIds,
      storyAccountById,
      ...(storyOnly.stoppedEarly ? { stoppedEarly: storyOnly.stoppedEarly } : {}),
    }
  }

  let token: string
  try {
    token = deps.decrypt(account.access_token_encrypted)
  } catch {
    const classified: ClassifiedInsightsError = {
      error_code: 'token_expired',
      error_message: 'El token de acceso de Instagram expiró o no es válido.',
      fatal: true,
    }
    // One row surfaces the account error for banners; do not retire unattempted posts.
    // Never stamp a Story with a newer error row — that would hide a prior ok snapshot.
    const rows = selected.length ? [errorSnapshot(selected[0].id, account.id, classified)] : []
    return {
      summary: {
        username,
        ok: 0,
        errors: rows.length,
        skipped: 0,
        error_code: 'token_expired',
      },
      rows,
      storyFinalizeIds: [],
      storyAccountById,
    }
  }

  const rows: InsightsSnapshotInsert[] = []
  const storyFinalizeIds: string[] = []
  let ok = 0
  let errors = 0
  let skipped = 0
  let fatalCode: InsightsErrorCode | undefined
  let stop = false
  let stoppedEarly: 'time_budget' | 'lease_lost' | undefined
  let batchesCompleted = 0

  // Stories first: live Stories near 24h expiry must not wait behind feed posts.
  if (pendingStories.length) {
    const storyResult = await syncAccountStories(account, token, pendingStories, deps, {
      now: opts.now,
      deadlineAt: opts.deadlineAt,
      concurrency: opts.concurrency,
      presence,
    })
    rows.push(...storyResult.rows)
    storyFinalizeIds.push(...storyResult.finalizeIds)
    ok += storyResult.ok
    errors += storyResult.errors
    skipped += storyResult.skipped
    if (storyResult.fatalCode) fatalCode = storyResult.fatalCode
    if (storyResult.stoppedEarly) stoppedEarly = storyResult.stoppedEarly
  }

  // Process in chunks of concurrency so we can stop the account after a fatal error
  // without starting more Meta calls. Unattempted posts get no placeholder rows.
  // Skip feed Meta after a Story fatal error or when the account already stopped early.
  for (
    let i = 0;
    i < selected.length && !stop && !fatalCode && stoppedEarly == null;
    i += opts.concurrency
  ) {
    const clock = deps.now?.() ?? new Date()
    if (clock.getTime() >= opts.deadlineAt.getTime()) {
      stoppedEarly = 'time_budget'
      break
    }

    const batch = selected.slice(i, i + opts.concurrency)
    const batchResults = await mapPool(batch, opts.concurrency, async (post) => {
      if (stop) {
        // Skip unattempted posts in this batch — do not insert error placeholders.
        return null
      }
      try {
        if (!post.published_media_id) {
          return errorSnapshot(post.id, account.id, {
            error_code: 'media_not_found',
            error_message: 'El medio publicado no está disponible en Instagram.',
            fatal: false,
          })
        }
        const insights = await deps.fetchInsights(account, token, post, {
          deadlineMs: opts.deadlineAt.getTime(),
        })
        return mapMetricsToSnapshot(post.id, account.id, insights)
      } catch (err) {
        const classified = classifyInsightsError(err)
        if (classified.fatal) {
          stop = true
          fatalCode = classified.error_code
        }
        return errorSnapshot(post.id, account.id, classified)
      }
    })

    for (const row of batchResults) {
      if (!row) continue
      rows.push(row)
      if (row.status === 'ok') ok++
      else errors++
    }
    batchesCompleted++

    // Fatal: stop further Meta calls; leave remaining posts without snapshots.
    if (stop) break

    // Renew lease every N batches so long single-account runs stay under the lease.
    if (deps.renewLease && batchesCompleted % opts.renewEveryBatches === 0 && i + opts.concurrency < selected.length) {
      try {
        await deps.renewLease()
      } catch {
        stoppedEarly = 'lease_lost'
        break
      }
    }
  }

  // Thumbnail backfill: even when insights already exist / lookback skipped the post.
  // Skip entirely on lease_lost; on time_budget still attempt while deadline remains.
  // Skip Meta when insights already hit a fatal auth/rate-limit error.
  if (stoppedEarly !== 'lease_lost') {
    const thumbResult = await backfillReelThumbnails(account, token, feedPosts, deps, {
      concurrency: opts.concurrency,
      maxThumbnails: opts.maxThumbnails,
      deadlineAt: opts.deadlineAt,
      renewEveryBatches: opts.renewEveryBatches,
      skipMeta: !!fatalCode,
    })
    if (thumbResult.fatalCode && !fatalCode) fatalCode = thumbResult.fatalCode
    if (thumbResult.stoppedEarly && !stoppedEarly) stoppedEarly = thumbResult.stoppedEarly
  }

  const storyIds = new Set(storyPosts.map((p) => p.id))
  const safeRows = await dropShadowingStoryFailures(rows, storyIds, deps.hasOkSnapshot)

  return {
    summary: {
      username,
      ok,
      errors,
      skipped,
      ...(fatalCode ? { error_code: fatalCode } : {}),
    },
    rows: safeRows,
    storyFinalizeIds,
    storyAccountById,
    ...(stoppedEarly ? { stoppedEarly } : {}),
  }
}

async function syncTikTokAccount(
  account: SyncAccount,
  deps: InsightsSyncDeps,
  opts: { lookbackDays: number; maxPosts: number; now: Date },
): Promise<{ summary: AccountSyncSummary; rows: InsightsSnapshotInsert[] }> {
  const username = accountDisplayName(account)
  const posts = await deps.listPublishedPosts(account.id)
  const presence = await deps.listPostIdsWithSnapshots(posts.map((p) => p.id))
  // Only insert skipped once per post — never call the TikTok API
  // (current tokens lack video.list). Re-including lookback posts would spam daily rows.
  const selected = selectPostsForSync(
    posts,
    presence.captured,
    opts.now,
    opts.lookbackDays,
    opts.maxPosts,
    { onlyUncaptured: true },
  )
  const rows = selected.map((p) => skippedTikTokSnapshot(p.id, account.id))
  return {
    summary: {
      username,
      ok: 0,
      errors: 0,
      skipped: rows.length,
      ...(rows.length ? { error_code: 'unsupported_platform' as const } : {}),
    },
    rows,
  }
}

async function syncYouTubeAccount(
  account: SyncAccount,
  deps: InsightsSyncDeps,
  opts: { lookbackDays: number; maxPosts: number; now: Date },
): Promise<{ summary: AccountSyncSummary; rows: InsightsSnapshotInsert[] }> {
  const username = accountDisplayName(account)
  const posts = await deps.listPublishedPosts(account.id)
  const presence = await deps.listPostIdsWithSnapshots(posts.map((p) => p.id))
  const selected = selectPostsForSync(
    posts.filter((p) => Boolean(p.published_media_id)),
    presence.captured,
    opts.now,
    opts.lookbackDays,
    opts.maxPosts,
  )
  if (!selected.length) {
    return { summary: { username, ok: 0, errors: 0, skipped: 0 }, rows: [] }
  }

  // Lazy import so Instagram-only runs don't load YouTube crypto/token paths unnecessarily.
  const { fetchYouTubeInsightsForPosts } = await import('./youtube-store')
  let insights: Awaited<ReturnType<typeof fetchYouTubeInsightsForPosts>>
  try {
    insights = await fetchYouTubeInsightsForPosts(account.id, selected)
  } catch (err) {
    console.error(
      '[insights-sync] YouTube stats failed:',
      account.id,
      err instanceof Error ? err.message : err,
    )
    const rows = selected.map((p) => ({
      post_id: p.id,
      account_id: account.id,
      status: 'error' as const,
      error_code: 'youtube_error' as const,
      error_message: err instanceof Error ? err.message.slice(0, 300) : 'YouTube insights failed',
      views: null,
      reach: null,
      likes: null,
      comments: null,
      saved: null,
      shares: null,
      total_interactions: null,
      avg_watch_time_ms: null,
      video_view_total_time_ms: null,
      raw: null,
    }))
    return { summary: { username, ok: 0, errors: rows.length, skipped: 0, error_code: 'youtube_error' }, rows }
  }

  const rows: InsightsSnapshotInsert[] = insights.map((row) => ({
    post_id: row.postId,
    account_id: account.id,
    status: row.ok ? ('ok' as const) : ('error' as const),
    error_code: row.ok ? null : ('media_not_found' as const),
    error_message: row.ok ? null : 'YouTube video statistics not found.',
    views: row.views,
    reach: null,
    likes: row.likes,
    comments: row.comments,
    saved: null,
    shares: null,
    total_interactions:
      row.likes != null || row.comments != null ? (row.likes ?? 0) + (row.comments ?? 0) : null,
    avg_watch_time_ms: null,
    video_view_total_time_ms: null,
    raw: null,
  }))
  const ok = rows.filter((r) => r.status === 'ok').length
  const errors = rows.length - ok
  return { summary: { username, ok, errors, skipped: 0 }, rows }
}

/** Orchestrator: per-account isolation; continues after one account fails.
 * Snapshots are inserted after each account so a mid-run timeout keeps completed work.
 * Stops starting new Meta work after the time budget or when lease renew fails.
 */
export async function syncSocialPostInsights(deps: InsightsSyncDeps): Promise<SyncSummary> {
  const lookbackDays = deps.lookbackDays ?? LOOKBACK_DAYS
  const concurrency = deps.concurrency ?? CONCURRENCY
  const maxPosts = deps.maxPostsPerAccount ?? MAX_POSTS_PER_ACCOUNT
  const maxThumbnails = deps.maxThumbnailBackfillPerAccount ?? MAX_THUMBNAIL_BACKFILL_PER_ACCOUNT
  const now = deps.now?.() ?? new Date()
  const deadlineAt =
    deps.deadlineAt ?? new Date(now.getTime() + INSIGHTS_SYNC_TIME_BUDGET_MS)

  const accounts = await deps.listActiveAccounts()
  const summaries: AccountSyncSummary[] = []
  let inserted = 0
  let partial = false
  let stopReason: SyncSummary['stop_reason']

  for (const account of accounts) {
    const clock = deps.now?.() ?? new Date()
    if (clock.getTime() >= deadlineAt.getTime()) {
      partial = true
      stopReason = 'time_budget'
      break
    }

    try {
      if (account.platform === 'tiktok' || account.api_host === 'tiktok') {
        const result = await syncTikTokAccount(account, deps, { lookbackDays, maxPosts, now })
        summaries.push(result.summary)
        if (result.rows.length) {
          inserted += await deps.insertSnapshots(result.rows)
        }
      } else if (account.platform === 'youtube' || account.api_host === 'youtube') {
        const result = await syncYouTubeAccount(account, deps, { lookbackDays, maxPosts, now })
        summaries.push(result.summary)
        if (result.rows.length) {
          inserted += await deps.insertSnapshots(result.rows)
        }
      } else {
        const result = await syncInstagramAccount(account, deps, {
          lookbackDays,
          concurrency,
          maxPosts,
          maxThumbnails,
          now,
          deadlineAt,
          renewEveryBatches: LEASE_RENEW_EVERY_BATCHES,
        })
        summaries.push(result.summary)
        if (result.rows.length) {
          inserted += await deps.insertSnapshots(result.rows)
        }
        // Stamp finalized_at only after insertSnapshots succeeded (or no insert was needed).
        await finalizeStoriesAfterSuccessfulInsert(
          result.storyFinalizeIds,
          result.rows,
          deps,
          result.storyAccountById,
        )
        if (result.stoppedEarly) {
          partial = true
          stopReason = result.stoppedEarly
          break
        }
      }
      try {
        await deps.renewLease?.()
      } catch {
        partial = true
        stopReason = 'lease_lost'
        break
      }
    } catch (err) {
      console.error(
        '[insights-sync] account failed unexpectedly:',
        account.id,
        err instanceof Error ? err.message : err,
      )
      summaries.push({
        username: accountDisplayName(account),
        ok: 0,
        errors: 1,
        skipped: 0,
        error_code: 'meta_error',
      })
      try {
        await deps.renewLease?.()
      } catch {
        partial = true
        stopReason = 'lease_lost'
        break
      }
    }
  }

  // Retention: drop old history but always keep the latest snapshot per post.
  // Non-fatal — a purge failure must not fail an otherwise successful sync.
  if (deps.purgeOldSnapshots) {
    try {
      await deps.purgeOldSnapshots()
    } catch (err) {
      console.error(
        '[insights-sync] retention purge failed:',
        err instanceof Error ? err.message : err,
      )
    }
  }

  return {
    accounts: summaries,
    inserted,
    ...(partial ? { partial: true, stop_reason: stopReason } : {}),
  }
}

/** Chunk ids for PostgREST `.in(...)` filters (URL / request size). */
export function chunkIds<T>(ids: T[], size = 100): T[][] {
  if (size <= 0) return [ids]
  const out: T[][] = []
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size))
  return out
}

/** Default deps wired to Supabase + Meta. Used by cron and admin sync. */
export function createDefaultInsightsSyncDeps(): InsightsSyncDeps {
  return {
    async listActiveAccounts() {
      const { data, error } = await supabaseAdmin()
        .from('gaveho_social_accounts')
        .select('id,platform,username,label,api_host,access_token_encrypted,is_active')
        .eq('is_active', true)
      if (error) throw new Error('Could not load social accounts.')
      return (data ?? []) as SyncAccount[]
    },
    async listPublishedPosts(accountId) {
      const lookbackIso = new Date(Date.now() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString()
      const db = supabaseAdmin()
      // Lookback refresh + RPC anti-join so never-captured older posts stay reachable
      // even after the newest N already have snapshots (PostgREST-safe, capped).
      // Plus reels missing thumbnail_url (may already have insights outside lookback).
      const lookbackQuery = (cols: string) =>
        db
          .from('gaveho_social_posts')
          .select(cols)
          .eq('account_id', accountId)
          .eq('status', 'published')
          .or(`published_at.gte.${lookbackIso},published_at.is.null`)
          .order('published_at', { ascending: false, nullsFirst: false })
          .limit(MAX_POSTS_PER_ACCOUNT * 2)

      const missingThumbsQuery = (cols: string) =>
        db
          .from('gaveho_social_posts')
          .select(cols)
          .eq('account_id', accountId)
          .eq('status', 'published')
          .eq('platform', 'instagram')
          .eq('media_type', 'reel')
          .is('thumbnail_url', null)
          .not('published_media_id', 'is', null)
          .order('published_at', { ascending: false, nullsFirst: false })
          .limit(MAX_THUMBNAIL_BACKFILL_PER_ACCOUNT * 2)

      let lookback: unknown[] | null = null
      let uncaptured: unknown[] | null = null
      let missingThumbs: unknown[] | null = null

      {
        const [
          { data: lb, error: lookbackErr },
          { data: uc, error: uncapturedErr },
          { data: mt, error: missingThumbsErr },
        ] = await Promise.all([
          lookbackQuery(SYNC_POST_COLS_WITH_THUMB),
          db.rpc('gaveho_list_uncaptured_published_posts', {
            p_account_id: accountId,
            p_limit: MAX_POSTS_PER_ACCOUNT * 4,
          }),
          missingThumbsQuery(SYNC_POST_COLS_WITH_THUMB),
        ])

        // Additive column not migrated yet: soft-degrade (skip thumb query; posts still sync).
        if (
          (lookbackErr && isUndefinedColumnError(lookbackErr)) ||
          (missingThumbsErr && isUndefinedColumnError(missingThumbsErr))
        ) {
          const msg = `${lookbackErr?.message ?? ''} ${missingThumbsErr?.message ?? ''}`.toLowerCase()
          const retryCols = msg.includes('story_metrics_finalized_at')
            ? SYNC_POST_COLS_WITH_THUMB_NO_STORY
            : SYNC_POST_COLS_NO_THUMB
          console.warn(
            '[insights-sync] additive post column missing; retrying published-post select',
            retryCols === SYNC_POST_COLS_NO_THUMB ? 'without thumbnail_url' : 'without story_metrics_finalized_at',
          )
          let retry = await lookbackQuery(retryCols)
          if (retry.error && isUndefinedColumnError(retry.error)) {
            retry = await lookbackQuery(SYNC_POST_COLS_NO_THUMB)
          }
          if (retry.error) throw new Error('Could not load published posts.')
          lookback = retry.data ?? []
          if (uncapturedErr) {
            if (isUndefinedColumnError(uncapturedErr)) {
              console.warn('[insights-sync] uncaptured RPC unavailable; continuing with lookback posts')
              uncaptured = []
            } else {
              throw new Error('Could not load published posts.')
            }
          } else {
            uncaptured = (uc as unknown[] | null) ?? []
          }
          missingThumbs = retryCols === SYNC_POST_COLS_NO_THUMB ? [] : (mt ?? [])
          if (retryCols === SYNC_POST_COLS_WITH_THUMB_NO_STORY && missingThumbsErr && isUndefinedColumnError(missingThumbsErr)) {
            missingThumbs = []
          }
        } else {
          if (lookbackErr || missingThumbsErr) {
            throw new Error('Could not load published posts.')
          }
          if (uncapturedErr) {
            if (isUndefinedColumnError(uncapturedErr)) {
              console.warn('[insights-sync] uncaptured RPC unavailable; continuing with lookback posts')
              uncaptured = []
            } else {
              throw new Error('Could not load published posts.')
            }
          } else {
            uncaptured = (uc as unknown[] | null) ?? []
          }
          lookback = lb ?? []
          missingThumbs = mt ?? []
        }
      }

      return mergePublishedPostRows([
        ...((lookback ?? []) as Array<Partial<SyncPost> & Pick<SyncPost, 'id'>>),
        ...((uncaptured ?? []) as Array<Partial<SyncPost> & Pick<SyncPost, 'id'>>),
        ...((missingThumbs ?? []) as Array<Partial<SyncPost> & Pick<SyncPost, 'id'>>),
      ])
    },
    async listPostIdsWithSnapshots(postIds) {
      if (!postIds.length) return { captured: new Set(), terminal: new Set(), ok: new Set() }
      const captured = new Set<string>()
      const terminal = new Set<string>()
      const ok = new Set<string>()
      const storyIds = new Set<string>()
      // Latest view: one row per post — avoids PostgREST max_rows truncating
      // duplicate snapshot rows as the table grows (daily inserts).
      // After the Story-prefer-ok view, latest status='ok' is enough for Stories;
      // pre-migration, a newer error/skipped row can hide an earlier ok snapshot.
      for (const chunk of chunkIds(postIds, 100)) {
        const { data, error } = await supabaseAdmin()
          .from('gaveho_social_post_insights_latest')
          .select('post_id, error_code, status')
          .in('post_id', chunk)
        if (error) throw new Error('Could not load existing insights.')
        for (const r of data ?? []) {
          const row = r as { post_id: string; error_code: string | null; status: string | null }
          captured.add(row.post_id)
          if (row.status === 'ok') ok.add(row.post_id)
          if (
            row.error_code &&
            TERMINAL_INSIGHTS_ERROR_CODES.has(row.error_code as InsightsErrorCode)
          ) {
            terminal.add(row.post_id)
          }
        }
        const { data: postRows, error: postErr } = await supabaseAdmin()
          .from('gaveho_social_posts')
          .select('id, media_type')
          .in('id', chunk)
        if (postErr) throw new Error('Could not load existing insights.')
        for (const p of postRows ?? []) {
          const row = p as { id: string; media_type: string | null }
          if (row.media_type === 'story') storyIds.add(row.id)
        }
      }
      const storyLookupIds = storyIdsNeedingBaseTableOkLookup(postIds, storyIds, ok).filter((id) =>
        captured.has(id),
      )
      if (storyLookupIds.length) {
        const hasOk = async (postId: string) => {
          const { data, error } = await supabaseAdmin()
            .from('gaveho_social_post_insights')
            .select('id')
            .eq('post_id', postId)
            .eq('status', 'ok')
            .limit(1)
          if (error) {
            console.error('[insights-sync] ok snapshot lookup failed:', error.message)
          }
          return interpretHasOkSnapshotQuery(error, data)
        }
        const storyOk = await lookupStoryIdsWithOkSnapshot(storyLookupIds, hasOk)
        for (const id of storyOk) ok.add(id)
      }
      return { captured, terminal, ok }
    },
    async insertSnapshots(rows) {
      const db = supabaseAdmin()
      const { data, error } = await db.from('gaveho_social_post_insights').insert(rows).select('id')
      if (error && isUndefinedColumnError(error)) {
        console.warn('[insights-sync] Story insight columns missing; inserting without them')
        const stripped = rows.map((row) => stripStoryInsightColumns(row as unknown as Record<string, unknown>))
        const retry = await db.from('gaveho_social_post_insights').insert(stripped).select('id')
        if (retry.error) {
          console.error('[insights-sync] insert failed:', retry.error.message)
          throw new Error('Could not insert insight snapshots.')
        }
        return retry.data?.length ?? 0
      }
      if (error) {
        console.error('[insights-sync] insert failed:', error.message)
        throw new Error('Could not insert insight snapshots.')
      }
      return data?.length ?? 0
    },
    async purgeOldSnapshots() {
      const { data, error } = await supabaseAdmin().rpc('gaveho_purge_old_insights_snapshots', {
        p_retain_days: INSIGHTS_RETENTION_DAYS,
      })
      if (error) {
        console.error('[insights-sync] retention purge failed:', error.message)
        throw new Error('Could not purge old insight snapshots.')
      }
      return typeof data === 'number' ? data : 0
    },
    async fetchInsights(account, token, post, fetchOpts) {
      if (account.api_host === 'tiktok' || account.api_host === 'youtube') {
        throw new MetaApiError(10, 'unsupported')
      }
      return fetchInstagramMediaInsights(
        { token, host: account.api_host },
        post.published_media_id!,
        post.media_type,
        fetchOpts,
      )
    },
    async fetchMediaThumbnailUrl(account, token, mediaId) {
      if (account.api_host === 'tiktok' || account.api_host === 'youtube') return null
      return fetchInstagramMediaThumbnailUrl({ token, host: account.api_host }, mediaId)
    },
    async storePostThumbnail(postId, sourceUrl) {
      const { mediaUrl } = await storeReelThumbnailFromUrl(postId, sourceUrl)
      const { error } = await supabaseAdmin()
        .from('gaveho_social_posts')
        .update({ thumbnail_url: mediaUrl })
        .eq('id', postId)
      if (error) {
        if (isUndefinedColumnError(error)) {
          console.warn('[insights-sync] thumbnail_url column missing; skipping persist')
          return mediaUrl
        }
        console.error('[insights-sync] thumbnail_url update failed:', error.message)
        throw new Error('Could not save thumbnail URL.')
      }
      return mediaUrl
    },
    async markThumbnailSkipped(postId) {
      const { error } = await supabaseAdmin()
        .from('gaveho_social_posts')
        .update({ thumbnail_url: THUMBNAIL_UNAVAILABLE_MARKER })
        .eq('id', postId)
      if (error) {
        if (isUndefinedColumnError(error)) {
          console.warn('[insights-sync] thumbnail_url column missing; skip marker not saved')
          return
        }
        console.error('[insights-sync] thumbnail skip marker failed:', error.message)
        throw new Error('Could not mark thumbnail skipped.')
      }
    },
    async hasOkSnapshot(postId) {
      const { data, error } = await supabaseAdmin()
        .from('gaveho_social_post_insights')
        .select('id')
        .eq('post_id', postId)
        .eq('status', 'ok')
        .limit(1)
      if (error) {
        console.error('[insights-sync] ok snapshot lookup failed:', error.message)
      }
      return interpretHasOkSnapshotQuery(error, data)
    },
    async loadLatestOkSnapshot(postId) {
      const load = (cols: string) =>
        supabaseAdmin()
          .from('gaveho_social_post_insights')
          .select(cols)
          .eq('post_id', postId)
          .eq('status', 'ok')
          .order('captured_at', { ascending: false })
          .limit(1)
          .maybeSingle<StoryOkSnapshotMetrics>()
      const { data, error } = await load(
        'views,reach,replies,shares,total_interactions,navigation,taps_forward,taps_back,exits,swipe_forward,follows,profile_visits,raw',
      )
      if (error && isUndefinedColumnError(error)) {
        console.warn(
          '[insights-sync] Story insight columns missing; loading prior ok snapshot without them',
        )
        const fallback = await load('views,reach,shares,total_interactions,raw')
        if (fallback.error) {
          console.error('[insights-sync] prior ok snapshot lookup failed:', fallback.error.message)
          throw new Error('Could not load prior ok insights snapshot.')
        }
        return fallback.data ?? null
      }
      if (error) {
        console.error('[insights-sync] prior ok snapshot lookup failed:', error.message)
        throw new Error('Could not load prior ok insights snapshot.')
      }
      return data ?? null
    },
    async loadLatestSnapshot(postId) {
      const { data, error } = await supabaseAdmin()
        .from('gaveho_social_post_insights_latest')
        .select('captured_at,status')
        .eq('post_id', postId)
        .maybeSingle<{ captured_at: string; status: string }>()
      if (error) {
        console.error('[insights-sync] latest story snapshot:', error.message)
        throw new Error('Could not load latest story snapshot.')
      }
      return data ? { captured_at: data.captured_at, status: data.status } : null
    },
    async finalizeStoryMetrics(postId) {
      const { error } = await supabaseAdmin()
        .from('gaveho_social_posts')
        .update({ story_metrics_finalized_at: new Date().toISOString() })
        .eq('id', postId)
        .is('story_metrics_finalized_at', null)
      if (error) {
        if (isUndefinedColumnError(error)) {
          console.warn('[insights-sync] story_metrics_finalized_at missing; skip finalize stamp')
          return
        }
        console.error('[insights-sync] story finalize failed:', error.message)
        throw new Error('Could not finalize story metrics.')
      }
    },
    decrypt: decryptToken,
  }
}

export const INSIGHTS_SYNC_LEASE_SECONDS = 600

export class InsightsSyncInProgressError extends Error {
  constructor(message = 'sincronización en curso') {
    super(message)
    this.name = 'InsightsSyncInProgressError'
  }
}

export type InsightsSyncLock = {
  acquire: (leaseSeconds?: number) => Promise<string | null>
  renew: (runId: string, leaseSeconds?: number) => Promise<boolean>
  release: (runId: string) => Promise<void>
}

/** Postgres lease-row lock (RPC). Not a session advisory lock — survives separate PostgREST txs. */
export function createInsightsSyncLock(): InsightsSyncLock {
  return {
    async acquire(leaseSeconds = INSIGHTS_SYNC_LEASE_SECONDS) {
      const { data, error } = await supabaseAdmin().rpc('gaveho_acquire_insights_sync_lock', {
        p_lease_seconds: leaseSeconds,
      })
      if (error) {
        console.error('[insights-sync] acquire lock failed:', error.message)
        throw new Error('Could not acquire insights sync lock.')
      }
      return (data as string | null) ?? null
    },
    async renew(runId, leaseSeconds = INSIGHTS_SYNC_LEASE_SECONDS) {
      const { data, error } = await supabaseAdmin().rpc('gaveho_renew_insights_sync_lock', {
        p_run_id: runId,
        p_lease_seconds: leaseSeconds,
      })
      if (error) {
        console.error('[insights-sync] renew lock failed:', error.message)
        return false
      }
      return data === true
    },
    async release(runId) {
      const { error } = await supabaseAdmin().rpc('gaveho_release_insights_sync_lock', {
        p_run_id: runId,
      })
      if (error) {
        console.error('[insights-sync] release lock failed:', error.message)
      }
    },
  }
}

export type InsightsSyncLockHelpers = {
  renewLease: () => Promise<void>
}

/** Run sync under a lease; second concurrent caller gets InsightsSyncInProgressError. */
export async function runInsightsSyncWithLock(
  sync: (helpers: InsightsSyncLockHelpers) => Promise<SyncSummary>,
  lock: InsightsSyncLock,
  leaseSeconds = INSIGHTS_SYNC_LEASE_SECONDS,
): Promise<SyncSummary> {
  const runId = await lock.acquire(leaseSeconds)
  if (!runId) throw new InsightsSyncInProgressError()
  try {
    return await sync({
      renewLease: async () => {
        const ok = await lock.renew(runId, leaseSeconds)
        if (!ok) throw new InsightsSyncLeaseLostError()
      },
    })
  } finally {
    await lock.release(runId)
  }
}

export async function runInsightsSync(opts: InsightsSyncDeadlineOpts = {}): Promise<SyncSummary> {
  return runInsightsSyncWithLock(async ({ renewLease }) => {
    const deps = createDefaultInsightsSyncDeps()
    deps.renewLease = renewLease
    const invocationDeadline = invocationDeadlineFromOpts(opts)
    if (invocationDeadline != null) {
      const budgetMs = insightsSyncBudgetForInvocation(invocationDeadline)
      deps.deadlineAt = new Date(Date.now() + budgetMs)
    }
    return syncSocialPostInsights(deps)
  }, createInsightsSyncLock())
}

/** Daily cron waits this long for a brief Story-capture lock before returning 409. */
export const INSIGHTS_CRON_BUSY_RETRY_BUDGET_MS = 65_000
export const INSIGHTS_CRON_BUSY_RETRY_INTERVAL_MS = 5_000

/**
 * Retry runInsightsSync while the 15-min Story capture holds the shared lock.
 * A capture tick at 11:00 UTC must not make the daily insights cron 409 and skip the day.
 */
export async function retryInsightsSyncWhileBusy(
  run: (syncOpts?: InsightsSyncDeadlineOpts) => Promise<SyncSummary> = runInsightsSync,
  opts: {
    budgetMs?: number
    intervalMs?: number
    now?: () => number
    sleep?: (ms: number) => Promise<void>
    deadlineMs?: number
    maxDurationMs?: number
  } = {},
): Promise<SyncSummary> {
  const budgetMs = opts.budgetMs ?? INSIGHTS_CRON_BUSY_RETRY_BUDGET_MS
  const intervalMs = opts.intervalMs ?? INSIGHTS_CRON_BUSY_RETRY_INTERVAL_MS
  const now = opts.now ?? Date.now
  const sleep =
    opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const deadline = now() + budgetMs
  const invocationDeadline = invocationDeadlineFromOpts(opts)
  const syncOpts: InsightsSyncDeadlineOpts | undefined =
    invocationDeadline != null
      ? { deadlineMs: invocationDeadline, maxDurationMs: invocationDeadline }
      : undefined
  while (true) {
    try {
      return await run(syncOpts)
    } catch (err) {
      if (!(err instanceof InsightsSyncInProgressError)) throw err
      const remaining = deadline - now()
      if (remaining <= 0) throw err
      if (
        invocationDeadline != null &&
        invocationDeadline - now() < INSIGHTS_SYNC_RETRY_MIN_REMAINING_MS
      ) {
        throw err
      }
      await sleep(Math.min(intervalMs, remaining))
    }
  }
}

export type StoryInsightsSyncSummary = {
  scanned: number
  synced: number
  finalized: number
  skipped: number
  errors: number
  partial?: boolean
  skippedBusy?: boolean
}

export type ActiveStoryRow = SyncPost & {
  story_metrics_finalized_at: string | null
}

export type ActiveStoryScanFilter = {
  publishedAtGte?: string
  expiredBefore?: string
  limit: number
}

/** Columns selected for the 15-minute Story capture scan (no thumbnail_url). */
export const ACTIVE_STORY_SELECT =
  'id,account_id,platform,media_type,published_media_id,published_at,published_permalink,story_metrics_finalized_at'

export function mapActiveStoryRow(
  row: Partial<ActiveStoryRow> & Pick<ActiveStoryRow, 'id'>,
): ActiveStoryRow {
  return {
    id: row.id,
    account_id: row.account_id ?? '',
    platform: row.platform ?? 'instagram',
    media_type: row.media_type ?? 'story',
    published_media_id: row.published_media_id ?? null,
    published_at: row.published_at ?? null,
    published_permalink: row.published_permalink ?? null,
    thumbnail_url: row.thumbnail_url ?? null,
    story_metrics_finalized_at: row.story_metrics_finalized_at ?? null,
  }
}

/** Live Stories always precede the expired unfinalized backlog. */
export function appendExpiredStoriesAfterLive(
  live: ActiveStoryRow[],
  expired: ActiveStoryRow[],
): ActiveStoryRow[] {
  return [...live, ...expired]
}

/**
 * Two bounded scans: live unfinalized Stories first (soonest expiry), then a
 * capped expired backlog so >100 expired rows cannot starve live Stories.
 */
export async function loadActiveStoriesForCapture(opts: {
  now?: Date
  query: (filter: ActiveStoryScanFilter) => Promise<ActiveStoryRow[]>
}): Promise<ActiveStoryRow[]> {
  const now = opts.now ?? new Date()
  const cutoff = new Date(now.getTime() - STORY_FINALIZE_AFTER_MS).toISOString()
  const live = await opts.query({ publishedAtGte: cutoff, limit: STORY_SCAN_LIMIT })
  const expired = await opts.query({
    expiredBefore: cutoff,
    limit: STORY_EXPIRED_SCAN_LIMIT,
  })
  return appendExpiredStoriesAfterLive(live, expired)
}

export type StoryCaptureDeps = {
  listActiveStories: () => Promise<ActiveStoryRow[]>
  loadLatestSnapshot: (postId: string) => Promise<StoryLatestSnapshot | null>
  hasOkSnapshot: (postId: string) => Promise<boolean>
  loadLatestOkSnapshot?: (postId: string) => Promise<StoryOkSnapshotMetrics | null>
  loadAccount: (accountId: string) => Promise<SyncAccount | null>
  fetchInsights: (
    account: SyncAccount,
    token: string,
    post: SyncPost,
    opts?: InsightsFetchOptions,
  ) => Promise<InstagramInsights>
  insertSnapshots: (rows: InsightsSnapshotInsert[]) => Promise<number>
  finalizeStoryMetrics: (postId: string) => Promise<void>
  decrypt: (encrypted: string) => string
}

const emptyStorySummary = (): StoryInsightsSyncSummary => ({
  scanned: 0,
  synced: 0,
  finalized: 0,
  skipped: 0,
  errors: 0,
})

async function createDefaultStoryCaptureDeps(): Promise<StoryCaptureDeps> {
  const base = createDefaultInsightsSyncDeps()
  return {
    async listActiveStories() {
      return loadActiveStoriesForCapture({
        now: new Date(),
        async query(filter) {
          let query = supabaseAdmin()
            .from('gaveho_social_posts')
            .select(ACTIVE_STORY_SELECT)
            .eq('platform', 'instagram')
            .eq('media_type', 'story')
            .eq('status', 'published')
            .is('story_metrics_finalized_at', null)
            .not('published_media_id', 'is', null)
          if (filter.publishedAtGte) {
            query = query.gte('published_at', filter.publishedAtGte)
          }
          if (filter.expiredBefore) {
            query = query.or(
              `published_at.lt.${filter.expiredBefore},published_at.is.null`,
            )
          }
          const { data, error } = await query
            .order('published_at', { ascending: true, nullsFirst: false })
            .limit(filter.limit)
          if (error) {
            if (isUndefinedColumnError(error)) {
              console.warn('[insights-sync] story metrics columns missing; skip active story capture')
              return []
            }
            throw new Error('Could not load active stories.')
          }
          return ((data ?? []) as Array<Partial<ActiveStoryRow> & Pick<ActiveStoryRow, 'id'>>).map(
            mapActiveStoryRow,
          )
        },
      })
    },
    loadLatestSnapshot: (postId) => base.loadLatestSnapshot!(postId),
    hasOkSnapshot: (postId) => base.hasOkSnapshot!(postId),
    loadLatestOkSnapshot: (postId) => base.loadLatestOkSnapshot!(postId),
    async loadAccount(accountId) {
      const { data, error } = await supabaseAdmin()
        .from('gaveho_social_accounts')
        .select('id,platform,username,label,api_host,access_token_encrypted,is_active')
        .eq('id', accountId)
        .maybeSingle<SyncAccount>()
      if (error || !data || !data.is_active) return null
      return data
    },
    fetchInsights: (account, token, post, fetchOpts) =>
      base.fetchInsights(account, token, post, fetchOpts),
    insertSnapshots: (rows) => base.insertSnapshots(rows),
    finalizeStoryMetrics: (postId) => base.finalizeStoryMetrics!(postId),
    decrypt: base.decrypt,
  }
}

async function repairThenStampStory(
  post: Pick<ActiveStoryRow, 'id' | 'account_id'>,
  deps: Pick<
    StoryCaptureDeps,
    'loadLatestSnapshot' | 'loadLatestOkSnapshot' | 'insertSnapshots' | 'finalizeStoryMetrics'
  >,
): Promise<void> {
  await repairShadowedStoryOkSnapshot({
    postId: post.id,
    accountId: post.account_id,
    loadLatestSnapshot: deps.loadLatestSnapshot,
    loadLatestOkSnapshot: deps.loadLatestOkSnapshot,
    insertSnapshots: deps.insertSnapshots,
  })
  await deps.finalizeStoryMetrics(post.id)
}

async function finalizeStoryWithPreservation(
  post: ActiveStoryRow,
  deps: StoryCaptureDeps,
  summary: StoryInsightsSyncSummary,
): Promise<void> {
  await repairShadowedStoryOkSnapshot({
    postId: post.id,
    accountId: post.account_id,
    loadLatestSnapshot: deps.loadLatestSnapshot,
    loadLatestOkSnapshot: deps.loadLatestOkSnapshot,
    insertSnapshots: deps.insertSnapshots,
  })
  const hasOk = await deps.hasOkSnapshot(post.id)
  if (!hasOk) {
    await deps.insertSnapshots([skippedStorySnapshot(post.id, post.account_id, 'story_expired')])
    summary.skipped++
  }
  await deps.finalizeStoryMetrics(post.id)
  summary.finalized++
}

/**
 * Pre-24h Story capture used by the 15-minute publisher cron.
 * Indexed lookup; returns immediately when no unfinalized Stories exist.
 * Never throws — callers wrap again so publishing cannot be disrupted.
 */
export async function syncActiveStoryInsights(opts: {
  maxDurationMs: number
  now?: Date
  deps?: StoryCaptureDeps
  /** Injected in tests. Production acquires the insights-sync lock. Pass null to skip. */
  lock?: InsightsSyncLock | null
}): Promise<StoryInsightsSyncSummary> {
  const summary = emptyStorySummary()
  const started = Date.now()
  const budget = Math.max(0, opts.maxDurationMs)
  const deadline = started + budget
  const now = opts.now ?? new Date()
  const remainingMs = () => deadline - Date.now()

  const lock =
    opts.lock !== undefined ? opts.lock : opts.deps ? null : createInsightsSyncLock()
  let lockRunId: string | null = null

  try {
    if (lock) {
      lockRunId = await lock.acquire(STORY_CAPTURE_LOCK_LEASE_SECONDS)
      if (!lockRunId) {
        return { ...emptyStorySummary(), skippedBusy: true }
      }
    }

    const deps = opts.deps ?? (await createDefaultStoryCaptureDeps())
    const stories = await deps.listActiveStories()
    summary.scanned = stories.length
    if (!stories.length) return summary

    const tokenByAccount = new Map<string, string | null>()
    const failedAccountIds = new Set<string>()
    let metaFetches = 0

    for (const post of stories) {
      if (remainingMs() < STORY_STOP_REMAINING_MS) {
        summary.partial = true
        break
      }
      try {
        const latest = await deps.loadLatestSnapshot(post.id)
        const action = classifyStorySyncAction({
          publishedAt: post.published_at,
          publishedMediaId: post.published_media_id,
          latestSnapshot: latest,
          finalizedAt: post.story_metrics_finalized_at,
          now,
          force: false,
        })

        if (action === 'skip_finalized' || action === 'wait' || action === 'skip_no_media_id') {
          if (action === 'skip_no_media_id') {
            const publishedMs = post.published_at ? Date.parse(post.published_at) : NaN
            if (Number.isFinite(publishedMs) && now.getTime() - publishedMs >= STORY_LIFETIME_MS) {
              await finalizeStoryWithPreservation(post, deps, summary)
            }
          }
          continue
        }

        const publishedMs = post.published_at ? Date.parse(post.published_at) : NaN
        const age = Number.isFinite(publishedMs) ? now.getTime() - publishedMs : Number.NaN

        if (action === 'finalize') {
          // After 24 h 30 m the grace window is closed; freeze without another Meta call.
          // Live Stories (< 24 h) must never be skipped as finalized — last live ticks still fetch.
          if (Number.isFinite(age) && age >= STORY_FINALIZE_AFTER_MS) {
            await finalizeStoryWithPreservation(post, deps, summary)
            continue
          }
          // < 24 h and 24 h–24 h 30 m: fall through and attempt one Meta fetch.
        }

        if (failedAccountIds.has(post.account_id)) continue

        if (remainingMs() < STORY_FETCH_MIN_REMAINING_MS) {
          summary.partial = true
          break
        }
        if (metaFetches >= STORY_META_FETCH_LIMIT) {
          summary.partial = true
          break
        }

        let token = tokenByAccount.get(post.account_id)
        if (token === undefined) {
          const account = await deps.loadAccount(post.account_id)
          if (!account) {
            tokenByAccount.set(post.account_id, null)
            failedAccountIds.add(post.account_id)
            summary.errors++
            continue
          }
          try {
            token = deps.decrypt(account.access_token_encrypted)
            tokenByAccount.set(post.account_id, token)
          } catch {
            tokenByAccount.set(post.account_id, null)
            failedAccountIds.add(post.account_id)
            summary.errors++
            continue
          }
        }
        if (!token) {
          failedAccountIds.add(post.account_id)
          continue
        }
        const account = await deps.loadAccount(post.account_id)
        if (!account) {
          failedAccountIds.add(post.account_id)
          summary.errors++
          continue
        }

        try {
          const requestTimeoutMs = storyGraphRequestTimeoutMs(deadline)
          if (requestTimeoutMs < STORY_GRAPH_MIN_TIMEOUT_MS) {
            summary.partial = true
            break
          }
          metaFetches++
          const insights = await deps.fetchInsights(account, token, post, {
            deadlineMs: deadline,
            requestTimeoutMs,
          })
          if (isEmptyStoryInsightsPayload(insights)) {
            throw new EmptyStoryInsightsError()
          }
          const row = mapMetricsToSnapshot(post.id, post.account_id, insights)
          let prior: StoryOkSnapshotMetrics | null = null
          if (deps.loadLatestOkSnapshot) {
            prior = await deps.loadLatestOkSnapshot(post.id)
          }
          const merged = preservePriorStoryOkSnapshot(row, prior)
          if (!merged) {
            if (Number.isFinite(age) && age >= STORY_LIFETIME_MS) {
              await repairThenStampStory(post, deps)
              summary.finalized++
            }
            continue
          }
          await deps.insertSnapshots([merged])
          summary.synced++
        } catch (err) {
          const classified = classifyInsightsError(err)
          // Fail closed: lookup errors throw and the outer per-story catch skips inserts.
          const hasOk = await deps.hasOkSnapshot(post.id)

          if (classified.error_code === 'story_insufficient_viewers') {
            if (shouldInsertStoryFailureSnapshot(hasOk)) {
              await deps.insertSnapshots([
                skippedStorySnapshot(post.id, post.account_id, 'story_insufficient_viewers'),
              ])
              summary.skipped++
            }
            continue
          }

          if (
            shouldFinalizeStoryAfterFetchFailure({
              ageMs: age,
              error: err,
              errorCode: classified.error_code,
            })
          ) {
            await finalizeStoryWithPreservation(post, deps, summary)
            continue
          }

          if (shouldInsertStoryFailureSnapshot(hasOk)) {
            await deps.insertSnapshots([errorSnapshot(post.id, post.account_id, classified)])
            summary.errors++
          }
          if (classified.fatal) {
            failedAccountIds.add(post.account_id)
          }
          continue
        }

        if (Number.isFinite(age) && age >= STORY_LIFETIME_MS) {
          await repairThenStampStory(post, deps)
          summary.finalized++
        }
      } catch (err) {
        console.error(
          '[insights-sync] active story capture failed:',
          post.id,
          err instanceof Error ? err.message : err,
        )
        summary.errors++
      }
    }
  } catch (err) {
    console.error(
      '[insights-sync] active story sync failed:',
      err instanceof Error ? err.message : err,
    )
    summary.errors++
  } finally {
    if (lock && lockRunId) {
      try {
        await lock.release(lockRunId)
      } catch (err) {
        console.error(
          '[insights-sync] story capture lock release failed:',
          err instanceof Error ? err.message : err,
        )
      }
    }
  }

  return summary
}
