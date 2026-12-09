import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MetaApiError } from './instagram'
import {
  averageMetricsByKey,
  bannerMessageForAccountError,
  chunkIds,
  classifyInsightsError,
  errorSnapshot,
  InsightsSyncInProgressError,
  mapMetricsToSnapshot,
  matchContentLog,
  normalizePermalink,
  runInsightsSyncWithLock,
  selectPostsForSync,
  skippedTikTokSnapshot,
  syncSocialPostInsights,
  topByViews,
  type InsightsSyncDeps,
  type SyncAccount,
  type SyncPost,
} from './insights-sync'
import type { InstagramInsights } from './instagram-insights'

const igAccount = (over: Partial<SyncAccount> = {}): SyncAccount => ({
  id: 'acc-ig-1',
  platform: 'instagram',
  username: 'gaveho_ai',
  label: 'GAVEHO AI',
  api_host: 'facebook',
  access_token_encrypted: 'enc-token',
  is_active: true,
  ...over,
})

const cadenza = (): SyncAccount =>
  igAccount({ id: 'acc-ig-2', username: 'cadenza.ops', label: 'Cadenza' })

const tiktokAccount = (): SyncAccount => ({
  id: 'acc-tt-1',
  platform: 'tiktok',
  username: 'gaveho.ai',
  label: 'TikTok',
  api_host: 'tiktok',
  access_token_encrypted: 'enc-tt',
  is_active: true,
})

const post = (over: Partial<SyncPost> & Pick<SyncPost, 'id' | 'account_id'>): SyncPost => ({
  platform: 'instagram',
  media_type: 'reel',
  published_media_id: 'media-1',
  published_at: new Date().toISOString(),
  published_permalink: 'https://www.instagram.com/reel/ABC/',
  ...over,
})

test('mapMetricsToSnapshot: maps shared metrics and reel watch times', () => {
  const insights: InstagramInsights = {
    media_id: 'm1',
    media_type: 'reel',
    metrics: {
      views: 100,
      reach: 80,
      likes: 10,
      comments: 2,
      saved: 3,
      shares: 1,
      total_interactions: 16,
      ig_reels_avg_watch_time: 4500,
      ig_reels_video_view_total_time: 90000,
    },
  }
  const row = mapMetricsToSnapshot('post-1', 'acc-1', insights)
  assert.equal(row.status, 'ok')
  assert.equal(row.views, 100)
  assert.equal(row.avg_watch_time_ms, 4500)
  assert.equal(row.video_view_total_time_ms, 90000)
  assert.equal(row.error_code, null)
})

test('mapMetricsToSnapshot: images omit reel fields; missing metrics stay null', () => {
  const insights: InstagramInsights = {
    media_id: 'm2',
    media_type: 'image',
    metrics: { views: 50, likes: 5 },
  }
  const row = mapMetricsToSnapshot('post-2', 'acc-1', insights)
  assert.equal(row.views, 50)
  assert.equal(row.reach, null)
  assert.equal(row.avg_watch_time_ms, null)
  assert.equal(row.video_view_total_time_ms, null)
})

test('classifyInsightsError: token 190 → token_expired fatal; permission → missing_permission', () => {
  const expired = classifyInsightsError(new MetaApiError(190, 'Session has expired'))
  assert.equal(expired.error_code, 'token_expired')
  assert.equal(expired.fatal, true)
  assert.ok(!expired.error_message.includes('Session has expired'))

  const perm = classifyInsightsError(new MetaApiError(10, 'Application does not have permission'))
  assert.equal(perm.error_code, 'missing_permission')
  assert.equal(perm.fatal, true)
  assert.match(perm.error_message, /instagram_business_manage_insights/)

  const media = classifyInsightsError(new MetaApiError(24, 'Media not found'))
  assert.equal(media.error_code, 'media_not_found')
  assert.equal(media.fatal, false)

  const other = classifyInsightsError(new MetaApiError(1, 'unknown boom secret-token'))
  assert.equal(other.error_code, 'meta_error')
  assert.equal(other.fatal, false)
  assert.ok(!other.error_message.includes('secret-token'))
})

test('classifyInsightsError: Meta object "missing permissions" (code 100) is media_not_found, not fatal', () => {
  const msg =
    "Unsupported get request. Object with ID '123' does not exist, cannot be loaded due to missing permissions, or does not support this operation"
  const classified = classifyInsightsError(new MetaApiError(100, msg))
  assert.equal(classified.error_code, 'media_not_found')
  assert.equal(classified.fatal, false)
  assert.ok(!classified.error_message.toLowerCase().includes('missing permissions'))
})

test('classifyInsightsError: temporary "Cannot access" is non-fatal meta_error (not permission)', () => {
  const classified = classifyInsightsError(
    new MetaApiError(1, 'Cannot access this resource temporarily'),
  )
  assert.equal(classified.error_code, 'meta_error')
  assert.equal(classified.fatal, false)
})

test('classifyInsightsError: rate-limit codes 4/17 are fatal for the account run', () => {
  for (const code of [4, 17, 32, 613]) {
    const classified = classifyInsightsError(new MetaApiError(code, 'Application request limit reached'))
    assert.equal(classified.error_code, 'meta_error', `code ${code}`)
    assert.equal(classified.fatal, true, `code ${code}`)
  }
})

test('normalizePermalink / matchContentLog: www vs bare host and igsh query', () => {
  assert.equal(
    normalizePermalink('https://www.instagram.com/reel/ABC/'),
    normalizePermalink('https://instagram.com/reel/ABC'),
  )
  assert.equal(
    normalizePermalink('https://www.instagram.com/reel/ABC/?utm=1'),
    normalizePermalink('https://www.instagram.com/reel/ABC'),
  )

  const logs = [
    {
      id: 'log-1',
      topic: 'Tema',
      category: 'tech',
      summary: '¿Y si…?',
      notes: null,
      instagram_url: 'https://instagram.com/reel/ABC/',
      blog_url: 'https://gaveho.com/blog/x',
    },
  ]
  assert.equal(matchContentLog('https://www.instagram.com/reel/ABC', logs)?.id, 'log-1')
  assert.equal(matchContentLog('https://www.instagram.com/reel/ABC/?igsh=1', logs)?.id, 'log-1')
  assert.equal(matchContentLog('https://instagram.com/reel/ABC/', logs)?.id, 'log-1')
  assert.equal(matchContentLog('https://www.instagram.com/reel/OTHER', logs), null)
})

test('averageMetricsByKey and topByViews', () => {
  const rows = [
    { key: 'tech', views: 100, reach: 80, likes: 10, comments: 1, saved: 2, shares: 0, total_interactions: 13 },
    { key: 'tech', views: 50, reach: 40, likes: 4, comments: 1, saved: null, shares: 1, total_interactions: 6 },
    { key: 'life', views: 200, reach: 150, likes: 20, comments: 5, saved: 8, shares: 2, total_interactions: 35 },
  ]
  const byCat = averageMetricsByKey(rows)
  const tech = byCat.find((r) => r.key === 'tech')!
  assert.equal(tech.count, 2)
  assert.equal(tech.views, 75)
  assert.equal(tech.saved, 2) // only one non-null

  const top = topByViews(rows, 2)
  assert.equal(top.length, 2)
  assert.equal(top[0].views, 200)
  assert.equal(top[1].views, 100)
})

test('bannerMessageForAccountError messages in Spanish', () => {
  assert.match(bannerMessageForAccountError('cadenza.ops', 'missing_permission')!, /instagram_business_manage_insights/)
  assert.match(bannerMessageForAccountError('@x', 'token_expired')!, /expiró/)
  assert.match(bannerMessageForAccountError('gaveho.ai', 'unsupported_platform')!, /video\.list/)
})

test('selectPostsForSync: onlyUncaptured skips lookback re-select for TikTok', () => {
  const now = new Date('2026-12-09T12:00:00Z')
  const posts = [
    post({ id: 'fresh', account_id: 'acc-tt-1', platform: 'tiktok', published_at: now.toISOString() }),
    post({
      id: 'old-captured',
      account_id: 'acc-tt-1',
      platform: 'tiktok',
      published_at: new Date('2026-11-01T12:00:00Z').toISOString(),
    }),
  ]
  const already = new Set(['old-captured'])
  const again = selectPostsForSync(posts, already, now, 90, 80)
  assert.ok(again.some((p) => p.id === 'old-captured'))

  const once = selectPostsForSync(posts, already, now, 90, 80, { onlyUncaptured: true })
  assert.deepEqual(
    once.map((p) => p.id),
    ['fresh'],
  )
})

test('chunkIds splits into fixed-size batches', () => {
  assert.deepEqual(chunkIds([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]])
  assert.deepEqual(chunkIds([], 10), [])
})

test('syncSocialPostInsights: per-account isolation, TikTok skipped, stop after fatal', async () => {
  const accounts = [igAccount(), cadenza(), tiktokAccount()]
  const postsByAccount: Record<string, SyncPost[]> = {
    'acc-ig-1': [
      post({ id: 'p1', account_id: 'acc-ig-1', published_media_id: 'm1' }),
      post({ id: 'p2', account_id: 'acc-ig-1', published_media_id: 'm2' }),
    ],
    'acc-ig-2': [
      post({ id: 'p3', account_id: 'acc-ig-2', published_media_id: 'm3' }),
      post({ id: 'p4', account_id: 'acc-ig-2', published_media_id: 'm4' }),
      post({ id: 'p5', account_id: 'acc-ig-2', published_media_id: 'm5' }),
    ],
    'acc-tt-1': [
      post({
        id: 'p6',
        account_id: 'acc-tt-1',
        platform: 'tiktok',
        published_media_id: null,
        published_permalink: 'https://www.tiktok.com/@gaveho.ai/video/1',
      }),
    ],
  }

  let metaCalls = 0
  const inserted: unknown[] = []

  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => accounts,
    listPublishedPosts: async (id) => postsByAccount[id] ?? [],
    listPostIdsWithSnapshots: async () => new Set(),
    insertSnapshots: async (rows) => {
      inserted.push(...rows)
      return rows.length
    },
    decrypt: () => 'plain-token',
    concurrency: 2,
    fetchInsights: async (account) => {
      metaCalls++
      if (account.id === 'acc-ig-2') {
        throw new MetaApiError(10, 'Application does not have permission for this action')
      }
      return {
        media_id: 'm',
        media_type: 'reel',
        metrics: { views: 10, likes: 1 },
      }
    },
  }

  const summary = await syncSocialPostInsights(deps)

  const ig = summary.accounts.find((a) => a.username === '@gaveho_ai')!
  assert.equal(ig.ok, 2)
  assert.equal(ig.errors, 0)

  const cad = summary.accounts.find((a) => a.username === '@cadenza.ops')!
  assert.equal(cad.error_code, 'missing_permission')
  assert.equal(cad.ok, 0)
  assert.equal(cad.errors, 3)
  // Fatal after first batch (concurrency 2): at most 2 Meta calls for cadenza, not 3
  assert.ok(metaCalls <= 2 /* gaveho */ + 2 /* cadenza first batch */)

  const tt = summary.accounts.find((a) => a.username === '@gaveho.ai')!
  assert.equal(tt.skipped, 1)
  assert.equal(tt.error_code, 'unsupported_platform')

  assert.equal(summary.inserted, 6)
  const skipped = inserted.filter((r) => (r as { status: string }).status === 'skipped')
  assert.equal(skipped.length, 1)
  assert.equal((skipped[0] as { error_code: string }).error_code, 'unsupported_platform')

  // No Meta call used TikTok
  assert.ok(metaCalls >= 2)
})

test('syncSocialPostInsights: TikTok does not re-insert skipped for already-captured posts', async () => {
  const ttPost = post({
    id: 'tt-1',
    account_id: 'acc-tt-1',
    platform: 'tiktok',
    published_media_id: null,
    published_permalink: 'https://www.tiktok.com/@gaveho.ai/video/1',
  })
  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => [tiktokAccount()],
    listPublishedPosts: async () => [ttPost],
    listPostIdsWithSnapshots: async () => new Set(['tt-1']),
    insertSnapshots: async (rows) => rows.length,
    decrypt: () => 'x',
    fetchInsights: async () => {
      throw new Error('should not call Meta for TikTok')
    },
  }
  const summary = await syncSocialPostInsights(deps)
  assert.equal(summary.inserted, 0)
  assert.equal(summary.accounts[0].skipped, 0)
})

test('syncSocialPostInsights: rate limit stops further Meta calls for the account', async () => {
  let metaCalls = 0
  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => [igAccount()],
    listPublishedPosts: async () => [
      post({ id: 'r1', account_id: 'acc-ig-1', published_media_id: 'm1' }),
      post({ id: 'r2', account_id: 'acc-ig-1', published_media_id: 'm2' }),
      post({ id: 'r3', account_id: 'acc-ig-1', published_media_id: 'm3' }),
    ],
    listPostIdsWithSnapshots: async () => new Set(),
    insertSnapshots: async (rows) => rows.length,
    decrypt: () => 'plain-token',
    concurrency: 1,
    fetchInsights: async () => {
      metaCalls++
      throw new MetaApiError(4, 'Application request limit reached')
    },
  }
  const summary = await syncSocialPostInsights(deps)
  assert.equal(summary.accounts[0].errors, 3)
  assert.ok(metaCalls <= 1)
})

test('runInsightsSyncWithLock: second caller gets InsightsSyncInProgressError; release always runs', async () => {
  let held: string | null = null
  let releaseCount = 0
  const lock = {
    async acquire() {
      if (held) return null
      held = 'run-1'
      return held
    },
    async release(runId: string) {
      releaseCount++
      if (held === runId) held = null
    },
  }

  const first = await runInsightsSyncWithLock(async () => ({ accounts: [], inserted: 0 }), lock)
  assert.equal(first.inserted, 0)
  assert.equal(releaseCount, 1)

  held = 'busy'
  await assert.rejects(
    () => runInsightsSyncWithLock(async () => ({ accounts: [], inserted: 1 }), lock),
    (err: unknown) => err instanceof InsightsSyncInProgressError && err.message === 'sincronización en curso',
  )
  assert.equal(releaseCount, 1)

  held = null
  await assert.rejects(
    () =>
      runInsightsSyncWithLock(async () => {
        throw new Error('boom')
      }, lock),
    /boom/,
  )
  assert.equal(releaseCount, 2)
  assert.equal(held, null)
})

test('errorSnapshot and skippedTikTokSnapshot shapes', () => {
  const err = errorSnapshot('p', 'a', classifyInsightsError(new MetaApiError(190, 'expired')))
  assert.equal(err.status, 'error')
  assert.equal(err.views, null)
  const skip = skippedTikTokSnapshot('p', 'a')
  assert.equal(skip.status, 'skipped')
  assert.equal(skip.error_code, 'unsupported_platform')
})
