/**
 * Server-only data loading for the admin Rendimiento view.
 * Reads via service-role client (RLS has no policies on gaveho_* tables).
 */
import { supabaseAdmin } from '@/lib/supabase'
import {
  LOOKBACK_DAYS,
  averageMetricsByKey,
  bannerMessageForAccountError,
  chunkIds,
  matchContentLog,
  topByViews,
  type ContentLogRow,
} from './insights-sync'
import type {
  AccountBanner,
  InsightSnapshot,
  RendimientoPayload,
  RendimientoPost,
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
} from './rendimiento-shared'

/** Cap published posts shipped to the admin client (newest first). */
export const RENDIMIENTO_MAX_POSTS = 200
/** Cap per-post snapshot history (newest first after filter). */
export const RENDIMIENTO_MAX_HISTORY_PER_POST = 30
/** PostgREST `.in` chunk size. */
export const RENDIMIENTO_IN_CHUNK = 100

const SNAPSHOT_COLS =
  'id,post_id,account_id,captured_at,status,error_code,error_message,views,reach,likes,comments,saved,shares,total_interactions,avg_watch_time_ms,video_view_total_time_ms'

export async function loadRendimientoData(): Promise<RendimientoPayload> {
  const db = supabaseAdmin()
  const lookbackIso = new Date(Date.now() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString()

  const [{ data: accounts, error: accErr }, { data: posts, error: postsErr }, { data: logs, error: logsErr }] =
    await Promise.all([
      db
        .from('gaveho_social_accounts')
        .select('id,username,label,platform,is_active')
        .eq('is_active', true)
        .order('username'),
      db
        .from('gaveho_social_posts')
        .select(
          'id,account_id,platform,media_type,media_urls,cover_url,caption,published_at,published_permalink,status',
        )
        .eq('status', 'published')
        .gte('published_at', lookbackIso)
        .order('published_at', { ascending: false })
        .limit(RENDIMIENTO_MAX_POSTS),
      db.from('gaveho_content_log').select('id,topic,category,summary,notes,instagram_url,blog_url'),
    ])

  if (accErr) console.error('[rendimiento] accounts:', accErr.message)
  if (postsErr) console.error('[rendimiento] posts:', postsErr.message)
  if (logsErr) console.error('[rendimiento] content_log:', logsErr.message)

  const accountList = accounts ?? []
  const postList = posts ?? []
  const contentLogs = (logs ?? []) as ContentLogRow[]
  const accountById = new Map(accountList.map((a) => [a.id, a]))

  const postIds = postList.map((p) => p.id)
  const latestByPost = new Map<string, InsightSnapshot>()
  const historyByPost = new Map<string, InsightSnapshot[]>()

  if (postIds.length) {
    // Prefer the latest view; fall back to full table if the migration/view is missing.
    try {
      for (const chunk of chunkIds(postIds, RENDIMIENTO_IN_CHUNK)) {
        const { data: latestRows, error: latestErr } = await db
          .from('gaveho_social_post_insights_latest')
          .select(SNAPSHOT_COLS)
          .in('post_id', chunk)
        if (latestErr) {
          console.error('[rendimiento] insights latest:', latestErr.message)
          break
        }
        for (const row of (latestRows ?? []) as InsightSnapshot[]) {
          latestByPost.set(row.post_id, row)
        }
      }

      for (const chunk of chunkIds(postIds, RENDIMIENTO_IN_CHUNK)) {
        const { data: histRows, error: histErr } = await db
          .from('gaveho_social_post_insights')
          .select(SNAPSHOT_COLS)
          .in('post_id', chunk)
          .gte('captured_at', lookbackIso)
          .order('captured_at', { ascending: false })
        if (histErr) {
          console.error('[rendimiento] insights history:', histErr.message)
          break
        }
        for (const row of (histRows ?? []) as InsightSnapshot[]) {
          const list = historyByPost.get(row.post_id) ?? []
          if (list.length >= RENDIMIENTO_MAX_HISTORY_PER_POST) continue
          list.push(row)
          historyByPost.set(row.post_id, list)
        }
      }
    } catch (err) {
      console.error('[rendimiento] insights load failed:', err instanceof Error ? err.message : err)
    }
  }

  const rendimientoPosts: RendimientoPost[] = postList.map((p) => {
    const acc = accountById.get(p.account_id)
    const log = matchContentLog(p.published_permalink, contentLogs)
    const history = historyByPost.get(p.id) ?? []
    const latest = latestByPost.get(p.id) ?? history[0] ?? null
    return {
      id: p.id,
      account_id: p.account_id,
      account_username: acc?.username ?? null,
      account_label: acc?.label ?? '—',
      platform: p.platform,
      media_type: p.media_type,
      media_urls: p.media_urls ?? [],
      cover_url: p.cover_url,
      caption: p.caption ?? '',
      published_at: p.published_at,
      published_permalink: p.published_permalink,
      category: log?.category ?? null,
      topic: log?.topic ?? null,
      summary: log?.summary ?? null,
      notes: log?.notes ?? null,
      blog_url: log?.blog_url ?? null,
      latest,
      history,
    }
  })

  const banners: AccountBanner[] = []
  for (const acc of accountList) {
    const accountPosts = rendimientoPosts.filter((p) => p.account_id === acc.id)
    const latestErrors = accountPosts
      .map((p) => p.latest)
      .filter((s): s is InsightSnapshot => !!s && (s.status === 'error' || s.status === 'skipped'))
    latestErrors.sort((a, b) => new Date(b.captured_at).getTime() - new Date(a.captured_at).getTime())
    const sample = latestErrors[0]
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

  const okRows = rendimientoPosts
    .filter((p) => p.latest?.status === 'ok')
    .map((p) => ({
      id: p.id,
      account: p.account_username ? `@${p.account_username}` : p.account_label,
      topic: p.topic,
      permalink: p.published_permalink,
      categoryKey: p.category ?? '(sin categoría)',
      accountKey: p.account_username ? `@${p.account_username}` : p.account_label,
      views: p.latest!.views,
      reach: p.latest!.reach,
      likes: p.latest!.likes,
      comments: p.latest!.comments,
      saved: p.latest!.saved,
      shares: p.latest!.shares,
      total_interactions: p.latest!.total_interactions,
    }))

  const byCategory = averageMetricsByKey(okRows.map((r) => ({ ...r, key: r.categoryKey })))
  const byAccount = averageMetricsByKey(okRows.map((r) => ({ ...r, key: r.accountKey })))
  const top5 = topByViews(okRows, 5).map((r) => ({
    id: r.id,
    account: r.account,
    topic: r.topic,
    views: r.views,
    permalink: r.permalink,
  }))

  const categories = [
    ...new Set(rendimientoPosts.map((p) => p.category).filter((c): c is string => !!c)),
  ].sort()

  return {
    posts: rendimientoPosts,
    banners,
    byCategory,
    byAccount,
    top5,
    accounts: accountList.map((a) => ({
      id: a.id,
      username: a.username,
      label: a.label,
      platform: a.platform,
    })),
    categories,
  }
}
