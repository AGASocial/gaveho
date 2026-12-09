/**
 * Sync Instagram media insights into gaveho_social_post_insights.
 *
 * Selection (documented choice):
 * - Published posts with a published_media_id
 * - Published in the last LOOKBACK_DAYS (90), OR never captured yet (no snapshot row)
 * - Per-account concurrency capped at CONCURRENCY; Meta is not called again for an
 *   account after a fatal auth/permission error in that run
 * - TikTok accounts: no API calls; insert skipped snapshots (token lacks video.list)
 */
import { MetaApiError, type ApiHost } from './instagram'
import { decryptToken } from './crypto'
import {
  fetchInstagramMediaInsights,
  type InstagramInsights,
} from './instagram-insights'
import { supabaseAdmin } from '@/lib/supabase'

export const LOOKBACK_DAYS = 90
export const CONCURRENCY = 3
export const MAX_POSTS_PER_ACCOUNT = 80

export type InsightsErrorCode =
  | 'token_expired'
  | 'missing_permission'
  | 'media_not_found'
  | 'meta_error'
  | 'unsupported_platform'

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
}

export type SyncAccount = {
  id: string
  platform: string
  username: string | null
  label: string
  api_host: ApiHost | 'tiktok'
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

/** Sanitize Meta / load errors into stable codes. Never includes raw secrets or tokens. */
export function classifyInsightsError(error: unknown): ClassifiedInsightsError {
  if (error instanceof MetaApiError) {
    if (error.code === 190) {
      return {
        error_code: 'token_expired',
        error_message: 'El token de acceso de Instagram expiró o no es válido.',
        fatal: true,
      }
    }
    // (#10) permission / (#200) API access blocked / OAuth permission denied
    if (error.code === 10 || error.code === 200 || /permission|oauth|access/i.test(error.message)) {
      return {
        error_code: 'missing_permission',
        error_message:
          'Falta el permiso de insights (instagram_business_manage_insights).',
        fatal: true,
      }
    }
    // Media deleted / invalid media id — common Meta codes
    if (
      error.code === 24 ||
      error.code === 100 ||
      /media.*(not found|does not exist|invalid|unavailable)/i.test(error.message)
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
    raw: null,
  }
}

/** Strip trailing slash and query/hash so permalinks match content-log URLs. */
export function normalizePermalink(url: string | null | undefined): string | null {
  if (!url) return null
  try {
    const u = new URL(url.trim())
    u.hash = ''
    u.search = ''
    let path = u.pathname
    if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1)
    u.pathname = path
    return u.toString().toLowerCase()
  } catch {
    const trimmed = url.trim().replace(/\/+$/, '').split('?')[0].split('#')[0]
    return trimmed.toLowerCase() || null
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
    case 'unsupported_platform':
      return 'TikTok: estadísticas no disponibles (falta el permiso video.list)'
    default:
      return null
  }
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
  listPostIdsWithSnapshots: (postIds: string[]) => Promise<Set<string>>
  insertSnapshots: (rows: InsightsSnapshotInsert[]) => Promise<number>
  fetchInsights: (
    account: SyncAccount,
    token: string,
    post: SyncPost,
  ) => Promise<InstagramInsights>
  decrypt: (encrypted: string) => string
  now?: () => Date
  lookbackDays?: number
  concurrency?: number
  maxPostsPerAccount?: number
}

function selectPostsForSync(
  posts: SyncPost[],
  alreadyCaptured: Set<string>,
  now: Date,
  lookbackDays: number,
  maxPosts: number,
): SyncPost[] {
  const cutoff = now.getTime() - lookbackDays * 24 * 60 * 60 * 1000
  const eligible = posts.filter((p) => {
    if (!p.published_media_id && p.platform === 'instagram') return false
    if (!alreadyCaptured.has(p.id)) return true
    if (!p.published_at) return true
    return new Date(p.published_at).getTime() >= cutoff
  })
  eligible.sort((a, b) => {
    const ta = a.published_at ? new Date(a.published_at).getTime() : 0
    const tb = b.published_at ? new Date(b.published_at).getTime() : 0
    return tb - ta
  })
  return eligible.slice(0, maxPosts)
}

async function syncInstagramAccount(
  account: SyncAccount,
  deps: InsightsSyncDeps,
  opts: { lookbackDays: number; concurrency: number; maxPosts: number; now: Date },
): Promise<{ summary: AccountSyncSummary; rows: InsightsSnapshotInsert[] }> {
  const username = accountDisplayName(account)
  const posts = await deps.listPublishedPosts(account.id)
  const already = await deps.listPostIdsWithSnapshots(posts.map((p) => p.id))
  const selected = selectPostsForSync(posts, already, opts.now, opts.lookbackDays, opts.maxPosts)

  if (!selected.length) {
    return { summary: { username, ok: 0, errors: 0, skipped: 0 }, rows: [] }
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
    const rows = selected.map((p) => errorSnapshot(p.id, account.id, classified))
    return {
      summary: {
        username,
        ok: 0,
        errors: rows.length,
        skipped: 0,
        error_code: 'token_expired',
      },
      rows,
    }
  }

  const rows: InsightsSnapshotInsert[] = []
  let ok = 0
  let errors = 0
  let fatalCode: InsightsErrorCode | undefined
  let stop = false

  // Process in chunks of concurrency so we can stop the account after a fatal error
  // without starting more Meta calls.
  for (let i = 0; i < selected.length && !stop; i += opts.concurrency) {
    const batch = selected.slice(i, i + opts.concurrency)
    const batchResults = await mapPool(batch, opts.concurrency, async (post) => {
      if (stop) {
        return errorSnapshot(post.id, account.id, {
          error_code: fatalCode ?? 'meta_error',
          error_message:
            fatalCode === 'token_expired'
              ? 'El token de acceso de Instagram expiró o no es válido.'
              : 'Falta el permiso de insights (instagram_business_manage_insights).',
          fatal: true,
        })
      }
      try {
        if (!post.published_media_id) {
          return errorSnapshot(post.id, account.id, {
            error_code: 'media_not_found',
            error_message: 'El medio publicado no está disponible en Instagram.',
            fatal: false,
          })
        }
        const insights = await deps.fetchInsights(account, token, post)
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
      rows.push(row)
      if (row.status === 'ok') ok++
      else errors++
    }

    // After a fatal error in this batch, mark remaining posts without further Meta calls.
    if (stop) {
      const remaining = selected.slice(i + batch.length)
      const classified: ClassifiedInsightsError = {
        error_code: fatalCode ?? 'meta_error',
        error_message:
          fatalCode === 'token_expired'
            ? 'El token de acceso de Instagram expiró o no es válido.'
            : 'Falta el permiso de insights (instagram_business_manage_insights).',
        fatal: true,
      }
      for (const post of remaining) {
        rows.push(errorSnapshot(post.id, account.id, classified))
        errors++
      }
      break
    }
  }

  return {
    summary: {
      username,
      ok,
      errors,
      skipped: 0,
      ...(fatalCode ? { error_code: fatalCode } : {}),
    },
    rows,
  }
}

async function syncTikTokAccount(
  account: SyncAccount,
  deps: InsightsSyncDeps,
  opts: { lookbackDays: number; maxPosts: number; now: Date },
): Promise<{ summary: AccountSyncSummary; rows: InsightsSnapshotInsert[] }> {
  const username = accountDisplayName(account)
  const posts = await deps.listPublishedPosts(account.id)
  const already = await deps.listPostIdsWithSnapshots(posts.map((p) => p.id))
  // Snapshot selected TikTok posts as skipped — never call the TikTok API
  // (current tokens lack video.list).
  const selected = selectPostsForSync(posts, already, opts.now, opts.lookbackDays, opts.maxPosts)
  const rows = selected.map((p) => skippedTikTokSnapshot(p.id, account.id))
  return {
    summary: {
      username,
      ok: 0,
      errors: 0,
      skipped: rows.length,
      error_code: 'unsupported_platform',
    },
    rows,
  }
}

/** Orchestrator: per-account isolation; continues after one account fails. */
export async function syncSocialPostInsights(deps: InsightsSyncDeps): Promise<SyncSummary> {
  const lookbackDays = deps.lookbackDays ?? LOOKBACK_DAYS
  const concurrency = deps.concurrency ?? CONCURRENCY
  const maxPosts = deps.maxPostsPerAccount ?? MAX_POSTS_PER_ACCOUNT
  const now = deps.now?.() ?? new Date()

  const accounts = await deps.listActiveAccounts()
  const summaries: AccountSyncSummary[] = []
  const allRows: InsightsSnapshotInsert[] = []

  for (const account of accounts) {
    try {
      const result =
        account.platform === 'tiktok' || account.api_host === 'tiktok'
          ? await syncTikTokAccount(account, deps, { lookbackDays, maxPosts, now })
          : await syncInstagramAccount(account, deps, { lookbackDays, concurrency, maxPosts, now })
      summaries.push(result.summary)
      allRows.push(...result.rows)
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
    }
  }

  const inserted = allRows.length ? await deps.insertSnapshots(allRows) : 0
  return { accounts: summaries, inserted }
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
      const { data, error } = await supabaseAdmin()
        .from('gaveho_social_posts')
        .select('id,account_id,platform,media_type,published_media_id,published_at,published_permalink')
        .eq('account_id', accountId)
        .eq('status', 'published')
        .order('published_at', { ascending: false })
      if (error) throw new Error('Could not load published posts.')
      return (data ?? []) as SyncPost[]
    },
    async listPostIdsWithSnapshots(postIds) {
      if (!postIds.length) return new Set()
      const { data, error } = await supabaseAdmin()
        .from('gaveho_social_post_insights')
        .select('post_id')
        .in('post_id', postIds)
      if (error) throw new Error('Could not load existing insights.')
      return new Set((data ?? []).map((r: { post_id: string }) => r.post_id))
    },
    async insertSnapshots(rows) {
      const { data, error } = await supabaseAdmin()
        .from('gaveho_social_post_insights')
        .insert(rows)
        .select('id')
      if (error) {
        console.error('[insights-sync] insert failed:', error.message)
        throw new Error('Could not insert insight snapshots.')
      }
      return data?.length ?? 0
    },
    async fetchInsights(account, token, post) {
      if (account.api_host === 'tiktok') {
        throw new MetaApiError(10, 'unsupported')
      }
      return fetchInstagramMediaInsights(
        { token, host: account.api_host },
        post.published_media_id!,
        post.media_type,
      )
    },
    decrypt: decryptToken,
  }
}

export async function runInsightsSync(): Promise<SyncSummary> {
  return syncSocialPostInsights(createDefaultInsightsSyncDeps())
}
