/**
 * Server-only data loading for the admin Rendimiento view.
 * Reads via service-role client (RLS has no policies on gaveho_* tables).
 */
import { isUndefinedColumnError } from '@/lib/supabase-errors'
import { supabaseAdmin } from '@/lib/supabase'
import {
  LOOKBACK_DAYS,
  bannerMessageForAccountError,
  chunkIds,
  matchContentLog,
  normalizePermalink,
  pickActionableAccountError,
  type ContentLogRow,
} from './insights-sync'
import { normalizeMetadataForDisplay, truncateMetadataForList } from './post-metadata'
import {
  asGenerationContext,
  effectiveProducer,
  truncateGenerationContextForList,
} from './producer-context'
import { lookupAgentKeyNames } from './posts'
import {
  aggregateByProducer,
  buildFeedRendimientoAggregates,
  buildStoryRendimientoStats,
  isRendimientoPostId,
  mergePostContentFields,
  type AccountBanner,
  type InsightSnapshot,
  type RendimientoPayload,
  type RendimientoPost,
} from './rendimiento-shared'

export type {
  AccountBanner,
  InsightSnapshot,
  MetricAverages,
  RendimientoPayload,
  RendimientoPost,
} from './rendimiento-shared'

export {
  displayMediaType,
  formatChicago,
  formatWatchSeconds,
  isRendimientoPostId,
} from './rendimiento-shared'

/** Cap published posts shipped to the admin client (newest first). */
export const RENDIMIENTO_MAX_POSTS = 200
/** Cap per-post snapshot history (newest first after filter). */
export const RENDIMIENTO_MAX_HISTORY_PER_POST = 30
/** PostgREST `.in` chunk size. */
export const RENDIMIENTO_IN_CHUNK = 100
/** Parallel Story ok fallback lookups (each query is limit 1). */
export const RENDIMIENTO_STORY_OK_FALLBACK_BATCH = 8

const SNAPSHOT_COLS =
  'id,post_id,account_id,captured_at,status,error_code,error_message,views,reach,likes,comments,saved,shares,total_interactions,avg_watch_time_ms,video_view_total_time_ms,replies,navigation,taps_forward,taps_back,exits,swipe_forward,follows,profile_visits'
const SNAPSHOT_COLS_BASE =
  'id,post_id,account_id,captured_at,status,error_code,error_message,views,reach,likes,comments,saved,shares,total_interactions,avg_watch_time_ms,video_view_total_time_ms'

const CONTENT_LOG_COLS = 'id,topic,category,summary,notes,instagram_url,blog_url'

/**
 * Candidate `instagram_url` values for a post permalink (www / bare, ± trailing slash).
 * Prefer {@link permalinkPathNeedle} + ilike for DB loads — exact `.in` misses query/hash variants.
 */
export function permalinkUrlCandidates(permalink: string | null | undefined): string[] {
  const raw = permalink?.trim()
  if (!raw) return []
  const out = new Set<string>([raw])
  const norm = normalizePermalink(raw)
  if (norm) {
    try {
      const u = new URL(norm)
      const pathNoSlash =
        u.pathname.length > 1 && u.pathname.endsWith('/') ? u.pathname.slice(0, -1) : u.pathname
      const pathSlash = pathNoSlash.endsWith('/') ? pathNoSlash : `${pathNoSlash}/`
      for (const host of ['instagram.com', 'www.instagram.com']) {
        out.add(`https://${host}${pathNoSlash}`)
        out.add(`https://${host}${pathSlash}`)
      }
    } catch {
      out.add(norm)
    }
  }
  return [...out]
}

/**
 * Instagram path used for bounded content_log `ilike` (e.g. `/reel/ABC`).
 * Matches DB rows that store raw URLs with query/hash or http schemes.
 */
export function permalinkPathNeedle(permalink: string | null | undefined): string | null {
  const norm = normalizePermalink(permalink)
  if (!norm) return null
  try {
    const path = new URL(norm).pathname
    if (!path || path === '/') return null
    const trimmed =
      path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path
    // Strict shortcode only — rejects `,()"'` and other PostgREST `.or()` separators.
    const feed = trimmed.match(/^\/(reel|p|tv)\/[A-Za-z0-9_-]+$/)
    if (feed) return feed[0]
    // Stories: /stories/username/mediaId (username may include . or _).
    const story = trimmed.match(/^\/stories\/[A-Za-z0-9._]+\/[A-Za-z0-9_-]+$/)
    return story ? story[0] : null
  } catch {
    return null
  }
}

/** Escape `%`, `_`, and `\` for PostgREST/Postgres ILIKE patterns. */
export function escapeIlikePattern(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
}

/**
 * Lazy-load snapshot history for one post (admin expand row).
 * Caps at RENDIMIENTO_MAX_HISTORY_PER_POST — avoids PostgREST max_rows truncation
 * from bulk-loading all snapshots for 200 posts.
 */
export async function loadPostInsightHistory(postId: string): Promise<InsightSnapshot[]> {
  if (!isRendimientoPostId(postId)) return []
  const db = supabaseAdmin()
  const query = (cols: string) =>
    db
      .from('gaveho_social_post_insights')
      .select(cols)
      .eq('post_id', postId)
      .order('captured_at', { ascending: false })
      .limit(RENDIMIENTO_MAX_HISTORY_PER_POST)

  let { data, error } = await query(SNAPSHOT_COLS)
  if (error && isUndefinedColumnError(error)) {
    console.warn('[rendimiento] Story insight columns missing; loading history without them')
    const retry = await query(SNAPSHOT_COLS_BASE)
    data = retry.data
    error = retry.error
  }
  if (error) {
    console.error('[rendimiento] post history:', error.message)
    return []
  }
  return ((data ?? []) as unknown as InsightSnapshot[]).map(normalizeInsightSnapshot)
}

/** Story ids whose latest view row is missing, error, or skipped — eligible for ok fallback. */
export function storyIdsNeedingLatestOkFallback(
  posts: Array<{ id: string; media_type: string }>,
  latestByPost: Map<string, Pick<InsightSnapshot, 'status'> | undefined>,
): string[] {
  const ids: string[] = []
  for (const post of posts) {
    if (post.media_type !== 'story') continue
    const latest = latestByPost.get(post.id)
    if (!latest || latest.status === 'error' || latest.status === 'skipped') ids.push(post.id)
  }
  return ids
}

/** Keep the newest status='ok' snapshot per post_id from a captured_at-desc (or mixed) row list. */
export function pickLatestOkSnapshotPerPost(rows: InsightSnapshot[]): Map<string, InsightSnapshot> {
  const sorted = [...rows].sort((a, b) => b.captured_at.localeCompare(a.captured_at))
  const out = new Map<string, InsightSnapshot>()
  for (const row of sorted) {
    if (row.status !== 'ok') continue
    if (!out.has(row.post_id)) out.set(row.post_id, row)
  }
  return out
}

/** Replace Story latest rows with a prior ok snapshot. Non-Story map entries stay untouched. */
export function applyStoryLatestOkFallback(
  latestByPost: Map<string, InsightSnapshot>,
  fallbackOkByPost: Map<string, InsightSnapshot>,
  storyIds: Iterable<string>,
): void {
  for (const id of storyIds) {
    const current = latestByPost.get(id)
    if (current?.status === 'ok') continue
    const fallback = fallbackOkByPost.get(id)
    if (fallback) latestByPost.set(id, fallback)
  }
}

/**
 * Load the newest status='ok' snapshot for each Story with one bounded query per id.
 * Used when the latest view is still newest-any-status (pre-migration) or a Story
 * has no ok row. Never scan multi-Story ok history through PostgREST.
 */
export async function loadStoryOkFallbacks(
  storyIds: string[],
  loadOne: (postId: string) => Promise<InsightSnapshot | null> = loadNewestOkSnapshotForPost,
): Promise<Map<string, InsightSnapshot>> {
  const out = new Map<string, InsightSnapshot>()
  if (!storyIds.length) return out
  for (let i = 0; i < storyIds.length; i += RENDIMIENTO_STORY_OK_FALLBACK_BATCH) {
    const batch = storyIds.slice(i, i + RENDIMIENTO_STORY_OK_FALLBACK_BATCH)
    const rows = await Promise.all(batch.map((id) => loadOne(id)))
    for (let j = 0; j < batch.length; j++) {
      const row = rows[j]
      if (row) out.set(batch[j], row)
    }
  }
  return out
}

async function loadNewestOkSnapshotForPost(postId: string): Promise<InsightSnapshot | null> {
  const db = supabaseAdmin()
  const query = (cols: string) =>
    db
      .from('gaveho_social_post_insights')
      .select(cols)
      .eq('post_id', postId)
      .eq('status', 'ok')
      .order('captured_at', { ascending: false })
      .limit(1)
      .maybeSingle()

  let { data, error } = await query(SNAPSHOT_COLS)
  if (error && isUndefinedColumnError(error)) {
    console.warn('[rendimiento] Story insight columns missing; loading ok fallback without them')
    const retry = await query(SNAPSHOT_COLS_BASE)
    data = retry.data
    error = retry.error
  }
  if (error) {
    console.error('[rendimiento] story ok fallback:', error.message)
    return null
  }
  if (!data) return null
  return normalizeInsightSnapshot(
    data as unknown as Partial<InsightSnapshot> & Pick<InsightSnapshot, 'id' | 'post_id'>,
  )
}

function normalizeInsightSnapshot(row: Partial<InsightSnapshot> & Pick<InsightSnapshot, 'id' | 'post_id'>): InsightSnapshot {
  return {
    id: row.id,
    post_id: row.post_id,
    account_id: row.account_id ?? '',
    captured_at: row.captured_at ?? '',
    status: row.status ?? 'error',
    error_code: row.error_code ?? null,
    error_message: row.error_message ?? null,
    views: row.views ?? null,
    reach: row.reach ?? null,
    likes: row.likes ?? null,
    comments: row.comments ?? null,
    saved: row.saved ?? null,
    shares: row.shares ?? null,
    total_interactions: row.total_interactions ?? null,
    avg_watch_time_ms: row.avg_watch_time_ms ?? null,
    video_view_total_time_ms: row.video_view_total_time_ms ?? null,
    replies: row.replies ?? null,
    navigation: row.navigation ?? null,
    taps_forward: row.taps_forward ?? null,
    taps_back: row.taps_back ?? null,
    exits: row.exits ?? null,
    swipe_forward: row.swipe_forward ?? null,
    follows: row.follows ?? null,
    profile_visits: row.profile_visits ?? null,
  }
}

/**
 * Fetch content_log rows for on-screen permalinks via path `ilike` (bounded).
 * Catches DB URLs with query/hash / http / www that exact `.in` candidates miss;
 * {@link matchContentLog} still normalizes both sides in memory.
 */
export async function loadContentLogsForPermalinks(
  permalinks: Array<string | null | undefined>,
): Promise<ContentLogRow[]> {
  const needles = new Set<string>()
  for (const p of permalinks) {
    const needle = permalinkPathNeedle(p)
    if (needle) needles.add(needle)
  }
  if (!needles.size) return []

  const db = supabaseAdmin()
  const logs: ContentLogRow[] = []
  const seen = new Set<string>()
  // Smaller chunks: each needle becomes an `or` ilike clause (URL length).
  for (const chunk of chunkIds([...needles], 25)) {
    const orFilter = chunk
      .map((path) => `instagram_url.ilike.%${escapeIlikePattern(path)}%`)
      .join(',')
    const { data, error } = await db
      .from('gaveho_content_log')
      .select(CONTENT_LOG_COLS)
      .or(orFilter)
      .not('instagram_url', 'is', null)
      .limit(RENDIMIENTO_IN_CHUNK)
    if (error) {
      console.error('[rendimiento] content_log:', error.message)
      break
    }
    for (const row of (data ?? []) as ContentLogRow[]) {
      if (seen.has(row.id)) continue
      seen.add(row.id)
      logs.push(row)
    }
  }
  return logs
}

const RENDIMIENTO_POST_COLS_PRODUCER =
  'id,account_id,platform,media_type,media_urls,cover_url,thumbnail_url,caption,published_at,published_permalink,published_media_id,story_metrics_finalized_at,status,metadata,producer,agent_key_id,generation_context'
const RENDIMIENTO_POST_COLS_FULL =
  'id,account_id,platform,media_type,media_urls,cover_url,thumbnail_url,caption,published_at,published_permalink,published_media_id,story_metrics_finalized_at,status,metadata'
const RENDIMIENTO_POST_COLS_THUMB =
  'id,account_id,platform,media_type,media_urls,cover_url,thumbnail_url,caption,published_at,published_permalink,published_media_id,story_metrics_finalized_at,status'
const RENDIMIENTO_POST_COLS_BASE =
  'id,account_id,platform,media_type,media_urls,cover_url,caption,published_at,published_permalink,published_media_id,status'

export async function loadRendimientoData(): Promise<RendimientoPayload> {
  const db = supabaseAdmin()
  const lookbackIso = new Date(Date.now() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString()

  const postsQuery = (cols: string) =>
    db
      .from('gaveho_social_posts')
      .select(cols)
      .eq('status', 'published')
      // Include null published_at (sync can capture them); newest non-null first.
      .or(`published_at.gte.${lookbackIso},published_at.is.null`)
      .order('published_at', { ascending: false, nullsFirst: false })
      .limit(RENDIMIENTO_MAX_POSTS)

  const [{ data: accounts, error: accErr }, postsPrimary] = await Promise.all([
    db
      .from('gaveho_social_accounts')
      .select('id,username,label,platform,is_active')
      .eq('is_active', true)
      .order('username'),
    postsQuery(RENDIMIENTO_POST_COLS_PRODUCER),
  ])

  let posts = postsPrimary.data
  let postsErr = postsPrimary.error
  // Additive column race: retry without producer / metadata / thumbnail_url so the dashboard does not go blank.
  if (postsErr && isUndefinedColumnError(postsErr)) {
    console.warn('[rendimiento] producer context columns missing; loading posts without them')
    const retry = await postsQuery(RENDIMIENTO_POST_COLS_FULL)
    posts = retry.data
    postsErr = retry.error
  }
  if (postsErr && isUndefinedColumnError(postsErr)) {
    const msg = (postsErr.message ?? '').toLowerCase()
    if (msg.includes('metadata')) {
      console.warn('[rendimiento] metadata column missing; loading posts without it')
      const retry = await postsQuery(RENDIMIENTO_POST_COLS_THUMB)
      posts = retry.data
      postsErr = retry.error
    }
  }
  if (postsErr && isUndefinedColumnError(postsErr)) {
    console.warn('[rendimiento] thumbnail_url / story columns missing; loading posts without them')
    const retry = await postsQuery(RENDIMIENTO_POST_COLS_BASE)
    posts = retry.data
    postsErr = retry.error
  }

  if (accErr) console.error('[rendimiento] accounts:', accErr.message)
  if (postsErr) console.error('[rendimiento] posts:', postsErr.message)

  type RendimientoPostRow = {
    id: string
    account_id: string
    platform: string
    media_type: string
    media_urls: string[] | null
    cover_url: string | null
    thumbnail_url?: string | null
    caption: string | null
    published_at: string | null
    published_permalink: string | null
    published_media_id?: string | null
    story_metrics_finalized_at?: string | null
    status: string
    metadata?: Record<string, unknown> | null
    producer?: string | null
    agent_key_id?: string | null
    generation_context?: Record<string, unknown> | null
  }
  const accountList = accounts ?? []
  const postList = (posts ?? []) as unknown as RendimientoPostRow[]
  // Bound to loaded posts only — never an unbounded content_log scan (PostgREST max_rows).
  const contentLogs = await loadContentLogsForPermalinks(postList.map((p) => p.published_permalink))
  const accountById = new Map(accountList.map((a) => [a.id, a]))
  const keyNames = await lookupAgentKeyNames(postList.map((p) => p.agent_key_id ?? null))

  const postIds = postList.map((p) => p.id)
  const latestByPost = new Map<string, InsightSnapshot>()

  if (postIds.length) {
    // Latest snapshot only on page load; history is lazy-loaded per expanded row.
    try {
      for (const chunk of chunkIds(postIds, RENDIMIENTO_IN_CHUNK)) {
        const latestQuery = (cols: string) =>
          db.from('gaveho_social_post_insights_latest').select(cols).in('post_id', chunk)
        let { data: latestRows, error: latestErr } = await latestQuery(SNAPSHOT_COLS)
        if (latestErr && isUndefinedColumnError(latestErr)) {
          console.warn('[rendimiento] Story insight columns missing; loading latest without them')
          const retry = await latestQuery(SNAPSHOT_COLS_BASE)
          latestRows = retry.data
          latestErr = retry.error
        }
        if (latestErr) {
          console.error('[rendimiento] insights latest:', latestErr.message)
          break
        }
        for (const row of (latestRows ?? []) as unknown as InsightSnapshot[]) {
          latestByPost.set(row.post_id, normalizeInsightSnapshot(row))
        }
      }

      // Pre-migration latest view is newest-any-status; after Story-prefer-ok, this
      // only runs for Stories with no ok row. Each lookup is one post, limit 1.
      const storyFallbackIds = storyIdsNeedingLatestOkFallback(postList, latestByPost)
      if (storyFallbackIds.length) {
        applyStoryLatestOkFallback(
          latestByPost,
          await loadStoryOkFallbacks(storyFallbackIds),
          storyFallbackIds,
        )
      }
    } catch (err) {
      console.error('[rendimiento] insights load failed:', err instanceof Error ? err.message : err)
    }
  }

  const rendimientoPosts: RendimientoPost[] = postList.map((p) => {
    const acc = accountById.get(p.account_id)
    const log = matchContentLog(p.published_permalink, contentLogs)
    const latest = latestByPost.get(p.id) ?? null
    const rawMeta = normalizeMetadataForDisplay(p.metadata ?? null)
    const merged = mergePostContentFields(rawMeta, log)
    return {
      id: p.id,
      account_id: p.account_id,
      account_username: acc?.username ?? null,
      account_label: acc?.label ?? '—',
      platform: p.platform,
      media_type: p.media_type,
      media_urls: p.media_urls ?? [],
      cover_url: p.cover_url,
      thumbnail_url: p.thumbnail_url ?? null,
      caption: p.caption ?? '',
      published_at: p.published_at,
      published_permalink: p.published_permalink,
      published_media_id: p.published_media_id ?? null,
      story_metrics_finalized_at: p.story_metrics_finalized_at ?? null,
      category: merged.category,
      topic: merged.topic,
      summary: merged.summary,
      notes: merged.notes,
      blog_url: merged.blog_url,
      producer: effectiveProducer(p.producer, rawMeta) ?? merged.producer,
      style: merged.style,
      series: merged.series,
      duration_sec: merged.duration_sec,
      tags: merged.tags,
      // Truncated for list payload; full metadata via insights-history expand.
      metadata: truncateMetadataForList(rawMeta).metadata,
      agent_key_id: p.agent_key_id ?? null,
      agent_key_name: p.agent_key_id ? (keyNames.get(p.agent_key_id) ?? null) : null,
      generation_context: truncateGenerationContextForList(asGenerationContext(p.generation_context)).generation_context,
      latest,
      // History lazy-loaded via GET /api/admin/social/insights-history
      history: [],
    }
  })

  const banners: AccountBanner[] = []
  for (const acc of accountList) {
    const accountPosts = rendimientoPosts.filter((p) => p.account_id === acc.id)
    const sample = pickActionableAccountError(
      accountPosts.map((p) => p.latest).filter((s): s is InsightSnapshot => !!s),
    )
    if (!sample?.error_code) continue
    const username = acc.username ? `@${acc.username}` : acc.label
    const message = bannerMessageForAccountError(username, sample.error_code)
    if (!message) continue
    banners.push({
      accountId: acc.id,
      username,
      message,
      errorCode: sample.error_code,
    })
  }

  const { byCategory, byAccount, byWorking, top5 } = buildFeedRendimientoAggregates(rendimientoPosts)
  const byProducer = aggregateByProducer(rendimientoPosts)
  const stories = buildStoryRendimientoStats(rendimientoPosts)

  const categories = [
    ...new Set(rendimientoPosts.map((p) => p.category).filter((c): c is string => !!c)),
  ].sort()
  const producers = [
    ...new Set(rendimientoPosts.map((p) => p.producer).filter((c): c is string => !!c)),
  ].sort()
  const styles = [
    ...new Set(rendimientoPosts.map((p) => p.style).filter((c): c is string => !!c)),
  ].sort()
  const seriesList = [
    ...new Set(rendimientoPosts.map((p) => p.series).filter((c): c is string => !!c)),
  ].sort()
  const allTags = [
    ...new Set(rendimientoPosts.flatMap((p) => p.tags).filter((t) => !!t)),
  ].sort()
  const metadataSparse = !rendimientoPosts.some(
    (p) => p.producer || p.style || p.series || (p.tags?.length ?? 0) > 0 || (p.metadata && Object.keys(p.metadata).length > 0),
  )

  return {
    posts: rendimientoPosts,
    banners,
    byCategory,
    byAccount,
    byWorking,
    byProducer,
    top5,
    stories,
    accounts: accountList.map((a) => ({
      id: a.id,
      username: a.username,
      label: a.label,
      platform: a.platform,
    })),
    categories,
    producers,
    styles,
    seriesList,
    allTags,
    metadataSparse,
  }
}

/** Load full (normalized) metadata for one post — used on Rendimiento expand. */
export async function loadPostMetadata(
  postId: string,
): Promise<Record<string, unknown> | null> {
  const ctx = await loadPostProductionContext(postId)
  return ctx.metadata
}

export type PostProductionContext = {
  metadata: Record<string, unknown> | null
  producer: string | null
  agent_key_id: string | null
  agent_key_name: string | null
  generation_context: Record<string, unknown> | null
}

/** Full producer + generation_context for Rendimiento expand (plain objects, never HTML). */
export async function loadPostProductionContext(postId: string): Promise<PostProductionContext> {
  const empty: PostProductionContext = {
    metadata: null,
    producer: null,
    agent_key_id: null,
    agent_key_name: null,
    generation_context: null,
  }
  if (!isRendimientoPostId(postId)) return empty
  const db = supabaseAdmin()
  const query = (cols: string) =>
    db.from('gaveho_social_posts').select(cols).eq('id', postId).maybeSingle()

  let { data, error } = await query('metadata,producer,agent_key_id,generation_context')
  if (error && isUndefinedColumnError(error)) {
    const retry = await query('metadata')
    data = retry.data
    error = retry.error
  }
  if (error) {
    if (isUndefinedColumnError(error)) return empty
    console.error('[rendimiento] post production context:', error.message)
    return empty
  }
  const row = (data ?? null) as {
    metadata?: Record<string, unknown> | null
    producer?: string | null
    agent_key_id?: string | null
    generation_context?: Record<string, unknown> | null
  } | null
  const metadata = normalizeMetadataForDisplay(row?.metadata ?? null)
  const agentKeyId = row?.agent_key_id ?? null
  const names = await lookupAgentKeyNames([agentKeyId])
  return {
    metadata,
    producer: effectiveProducer(row?.producer, metadata),
    agent_key_id: agentKeyId,
    agent_key_name: agentKeyId ? (names.get(agentKeyId) ?? null) : null,
    generation_context: asGenerationContext(row?.generation_context),
  }
}
