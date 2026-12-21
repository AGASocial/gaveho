import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MetaApiError } from './instagram'
import {
  ACTIVE_STORY_SELECT,
  averageMetricsByKey,
  bannerMessageForAccountError,
  chunkIds,
  classifyInsightsError,
  classifyStorySyncAction,
  dropShadowingStoryFailures,
  errorSnapshot,
  InsightsSyncInProgressError,
  InsightsSyncLeaseLostError,
  insightsSyncBudgetForInvocation,
  retryInsightsSyncWhileBusy,
  interpretHasOkSnapshotQuery,
  lookupStoryIdsWithOkSnapshot,
  isAbortOrTimeoutError,
  isEmptyStoryInsightsError,
  isEmptyStoryInsightsPayload,
  LEASE_RENEW_EVERY_BATCHES,
  loadActiveStoriesForCapture,
  mapMetricsToSnapshot,
  matchContentLog,
  mergePublishedPostRows,
  normalizePermalink,
  pickActionableAccountError,
  preservePriorStoryOkSnapshot,
  resolveHasOkSnapshot,
  runInsightsSyncWithLock,
  selectPostsForSync,
  shouldFinalizeStoryAfterFetchFailure,
  shouldInsertStoryFailureSnapshot,
  skippedStorySnapshot,
  skippedTikTokSnapshot,
  STORY_EXPIRED_SCAN_LIMIT,
  STORY_FETCH_MIN_REMAINING_MS,
  STORY_FINALIZE_AFTER_MS,
  STORY_LIFETIME_MS,
  STORY_META_FETCH_LIMIT,
  STORY_OK_LOOKUP_CONCURRENCY,
  STORY_SCAN_LIMIT,
  STORY_STOP_REMAINING_MS,
  storyIdsNeedingBaseTableOkLookup,
  storyGraphRequestTimeoutMs,
  syncActiveStoryInsights,
  syncSocialPostInsights,
  type StoryCaptureDeps,
  type StoryOkSnapshotMetrics,
  topByViews,
  type InsightsSnapshotInsert,
  type ActiveStoryRow,
  type InsightsSyncDeps,
  type SnapshotPresence,
  type SyncAccount,
  type SyncPost,
} from './insights-sync'
import { THUMBNAIL_UNAVAILABLE_MARKER } from './post-thumbnails'

const emptyPresence = (): SnapshotPresence => ({ captured: new Set(), terminal: new Set() })
const capturedPresence = (...ids: string[]): SnapshotPresence => ({
  captured: new Set(ids),
  terminal: new Set(),
})
import {
  applyStoryLatestOkFallback,
  escapeIlikePattern,
  permalinkPathNeedle,
  permalinkUrlCandidates,
  loadStoryOkFallbacks,
  pickLatestOkSnapshotPerPost,
  RENDIMIENTO_STORY_OK_FALLBACK_BATCH,
  storyIdsNeedingLatestOkFallback,
} from './rendimiento-data'
import type { InsightSnapshot } from './rendimiento-shared'
import { EmptyStoryInsightsError, type InstagramInsights } from './instagram-insights'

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
  thumbnail_url: null,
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
  const expired = classifyInsightsError(
    new MetaApiError(190, 'Error validating access token: Session has expired'),
  )
  assert.equal(expired.error_code, 'token_expired')
  assert.equal(expired.fatal, true)
  assert.ok(!expired.error_message.includes('Session has expired'))

  const perm = classifyInsightsError(
    new MetaApiError(10, '(#10) Application does not have permission for this action'),
  )
  assert.equal(perm.error_code, 'missing_permission')
  assert.equal(perm.fatal, true)
  assert.match(perm.error_message, /instagram_business_manage_insights/)

  const media = classifyInsightsError(new MetaApiError(24, '(#24) Media not found'))
  assert.equal(media.error_code, 'media_not_found')
  assert.equal(media.fatal, false)

  const other = classifyInsightsError(new MetaApiError(1, 'An unknown error occurred secret-token'))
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

test('classifyInsightsError: loose media wording on 1/10/200 is NOT media_not_found', () => {
  const code1 = classifyInsightsError(new MetaApiError(1, 'media is invalid for this request'))
  assert.equal(code1.error_code, 'meta_error')
  assert.equal(code1.fatal, false)

  const code10 = classifyInsightsError(new MetaApiError(10, 'media unavailable for insights'))
  assert.equal(code10.error_code, 'meta_error')
  assert.equal(code10.fatal, false)

  const code200 = classifyInsightsError(new MetaApiError(200, 'Published media not found for this app'))
  assert.equal(code200.error_code, 'meta_error')
  assert.equal(code200.fatal, false)
})

test('classifyInsightsError: code 100 bare "Object with ID … invalid parameter" is NOT media_not_found', () => {
  const classified = classifyInsightsError(
    new MetaApiError(100, "Object with ID '123' invalid parameter"),
  )
  assert.equal(classified.error_code, 'meta_error')
  assert.equal(classified.fatal, false)
})

test('classifyInsightsError: code 100 "Unsupported get request… does not exist" IS media_not_found', () => {
  const classified = classifyInsightsError(
    new MetaApiError(100, 'Unsupported get request. Object with ID does not exist'),
  )
  assert.equal(classified.error_code, 'media_not_found')
  assert.equal(classified.fatal, false)
})

test('classifyInsightsError: temporary "Cannot access" is non-fatal meta_error (not permission)', () => {
  const classified = classifyInsightsError(
    new MetaApiError(1, 'Cannot access this resource temporarily'),
  )
  assert.equal(classified.error_code, 'meta_error')
  assert.equal(classified.fatal, false)
})

test('classifyInsightsError: rate-limit codes 4/17 are rate_limited fatal for the account run', () => {
  for (const code of [4, 17, 32, 613]) {
    const classified = classifyInsightsError(
      new MetaApiError(code, '(#4) Application request limit reached'),
    )
    assert.equal(classified.error_code, 'rate_limited', `code ${code}`)
    assert.equal(classified.fatal, true, `code ${code}`)
  }
})

test('classifyInsightsError: ambiguous Graph (#10)/(#200) are non-fatal meta_error; clear wording/subcode is fatal', () => {
  // Realistic MetaApiError.message includes "Meta API error N: " + Graph body with (#N).
  const realistic10 = new MetaApiError(10, '(#10) An unexpected error has occurred')
  assert.match(realistic10.message, /Meta API error 10:.*\(#10\)/)
  const ambiguous = classifyInsightsError(realistic10)
  assert.equal(ambiguous.error_code, 'meta_error')
  assert.equal(ambiguous.fatal, false)

  const ambiguous200 = classifyInsightsError(
    new MetaApiError(200, '(#200) An unexpected error has occurred'),
  )
  assert.equal(ambiguous200.error_code, 'meta_error')
  assert.equal(ambiguous200.fatal, false)

  // Bare "permissions" / "OAuth" noise must not be account-fatal.
  const tempPerm = classifyInsightsError(
    new MetaApiError(10, '(#10) Temporary permissions glitch, try again'),
  )
  assert.equal(tempPerm.error_code, 'meta_error')
  assert.equal(tempPerm.fatal, false)

  const oauthNoise = classifyInsightsError(new MetaApiError(200, 'OAuthException'))
  assert.equal(oauthNoise.error_code, 'meta_error')
  assert.equal(oauthNoise.fatal, false)

  const clear = classifyInsightsError(
    new MetaApiError(10, '(#10) Application does not have permission for this action'),
  )
  assert.equal(clear.error_code, 'missing_permission')
  assert.equal(clear.fatal, true)

  const byScope = classifyInsightsError(
    new MetaApiError(10, 'Requires instagram_business_manage_insights'),
  )
  assert.equal(byScope.error_code, 'missing_permission')
  assert.equal(byScope.fatal, true)

  const bySubcode = classifyInsightsError(new MetaApiError(200, '(#200) Denied', 458))
  assert.equal(bySubcode.error_code, 'missing_permission')
  assert.equal(bySubcode.fatal, true)
})

test('normalizePermalink / matchContentLog: www vs bare host and igsh query; path case preserved', () => {
  assert.equal(
    normalizePermalink('https://www.instagram.com/reel/ABC/'),
    normalizePermalink('https://instagram.com/reel/ABC'),
  )
  assert.equal(
    normalizePermalink('https://www.instagram.com/reel/ABC/?utm=1'),
    normalizePermalink('https://www.instagram.com/reel/ABC'),
  )
  assert.equal(normalizePermalink('https://instagram.com/reel/AbC123'), 'https://instagram.com/reel/AbC123')
  assert.notEqual(
    normalizePermalink('https://instagram.com/reel/AbC'),
    normalizePermalink('https://instagram.com/reel/abc'),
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
  assert.match(bannerMessageForAccountError('cadenza.ops', 'rate_limited')!, /Límite de solicitudes/)
})

test('pickActionableAccountError: prefers token_expired over newer media_not_found', () => {
  const sample = pickActionableAccountError([
    {
      captured_at: '2026-12-09T10:00:00Z',
      status: 'error' as const,
      error_code: 'token_expired' as const,
    },
    {
      captured_at: '2026-12-09T12:00:00Z',
      status: 'error' as const,
      error_code: 'media_not_found' as const,
    },
    {
      captured_at: '2026-12-09T11:00:00Z',
      status: 'error' as const,
      error_code: 'meta_error' as const,
    },
  ])
  assert.equal(sample?.error_code, 'token_expired')

  const rate = pickActionableAccountError([
    {
      captured_at: '2026-12-09T12:00:00Z',
      status: 'error' as const,
      error_code: 'rate_limited' as const,
    },
    {
      captured_at: '2026-12-09T13:00:00Z',
      status: 'error' as const,
      error_code: 'media_not_found' as const,
    },
  ])
  assert.equal(rate?.error_code, 'rate_limited')

  const yt = pickActionableAccountError([
    {
      captured_at: '2026-12-09T14:00:00Z',
      status: 'error' as const,
      error_code: 'media_not_found' as const,
    },
    {
      captured_at: '2026-12-09T10:00:00Z',
      status: 'error' as const,
      error_code: 'youtube_error' as const,
    },
  ])
  assert.equal(yt?.error_code, 'youtube_error')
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

test('selectPostsForSync: already-captured with null published_at is not re-selected', () => {
  const now = new Date('2026-12-09T12:00:00Z')
  const posts = [
    post({ id: 'null-date', account_id: 'acc-ig-1', published_at: null }),
    post({ id: 'fresh', account_id: 'acc-ig-1', published_at: now.toISOString() }),
  ]
  const already = new Set(['null-date'])
  const selected = selectPostsForSync(posts, already, now, 90, 80)
  assert.deepEqual(
    selected.map((p) => p.id),
    ['fresh'],
  )
  // Never-captured null published_at remains eligible once
  const first = selectPostsForSync(posts, new Set(), now, 90, 80)
  assert.ok(first.some((p) => p.id === 'null-date'))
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

  let gavehoCalls = 0
  let cadenzaCalls = 0
  const insertBatches: number[] = []
  let renewCount = 0

  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => accounts,
    listPublishedPosts: async (id) => postsByAccount[id] ?? [],
    listPostIdsWithSnapshots: async () => emptyPresence(),
    insertSnapshots: async (rows) => {
      insertBatches.push(rows.length)
      return rows.length
    },
    renewLease: async () => {
      renewCount++
    },
    decrypt: () => 'plain-token',
    concurrency: 2,
    fetchInsights: async (account) => {
      if (account.id === 'acc-ig-1') gavehoCalls++
      if (account.id === 'acc-ig-2') cadenzaCalls++
      if (account.id === 'acc-ig-2') {
        throw new MetaApiError(10, '(#10) Application does not have permission for this action')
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
  // Fatal batch (concurrency 2): only attempted posts get rows; p5 is not placeholder-retired
  assert.equal(cad.errors, 2)
  // Exact Meta call counts: gaveho 2 posts; cadenza stops after first fatal batch (concurrency 2)
  assert.equal(gavehoCalls, 2)
  assert.equal(cadenzaCalls, 2)

  const tt = summary.accounts.find((a) => a.username === '@gaveho.ai')!
  assert.equal(tt.skipped, 1)
  assert.equal(tt.error_code, 'unsupported_platform')

  assert.equal(summary.inserted, 5)
  // Insert after each account (3 accounts with rows)
  assert.deepEqual(insertBatches, [2, 2, 1])
  assert.equal(renewCount, 3)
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
    listPostIdsWithSnapshots: async () => capturedPresence('tt-1'),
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
    listPostIdsWithSnapshots: async () => emptyPresence(),
    insertSnapshots: async (rows) => rows.length,
    decrypt: () => 'plain-token',
    concurrency: 1,
    fetchInsights: async () => {
      metaCalls++
      throw new MetaApiError(4, 'Application request limit reached')
    },
  }
  const summary = await syncSocialPostInsights(deps)
  // Only the attempted post is inserted; remaining stay uncaptured for a later run
  assert.equal(summary.accounts[0].errors, 1)
  assert.equal(summary.accounts[0].error_code, 'rate_limited')
  assert.equal(summary.inserted, 1)
  assert.ok(metaCalls <= 1)
})

test('syncSocialPostInsights: inserts after each account even if a later account fails', async () => {
  const insertBatches: number[] = []
  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => [igAccount(), cadenza()],
    listPublishedPosts: async (id) => [
      post({ id: `p-${id}`, account_id: id, published_media_id: 'm' }),
    ],
    listPostIdsWithSnapshots: async () => emptyPresence(),
    insertSnapshots: async (rows) => {
      insertBatches.push(rows.length)
      return rows.length
    },
    decrypt: () => 'plain-token',
    concurrency: 1,
    fetchInsights: async (account) => {
      if (account.id === 'acc-ig-2') throw new Error('boom mid-run')
      return { media_id: 'm', media_type: 'reel', metrics: { views: 1 } }
    },
  }
  // syncInstagramAccount catches Meta errors; unexpected throw from fetchInsights is classified.
  // Use listPublishedPosts throw for true unexpected account failure after first insert:
  let listed = 0
  const deps2: InsightsSyncDeps = {
    ...deps,
    listPublishedPosts: async (id) => {
      listed++
      if (id === 'acc-ig-2') throw new Error('account listing boom')
      return [post({ id: 'p1', account_id: id, published_media_id: 'm' })]
    },
  }
  const summary = await syncSocialPostInsights(deps2)
  assert.equal(insertBatches.length, 1)
  assert.equal(insertBatches[0], 1)
  assert.equal(summary.inserted, 1)
  assert.equal(summary.accounts.length, 2)
  assert.equal(summary.accounts[1].error_code, 'meta_error')
  assert.equal(listed, 2)
})

test('runInsightsSyncWithLock: second caller gets InsightsSyncInProgressError; release always runs', async () => {
  let held: string | null = null
  let releaseCount = 0
  let renewCount = 0
  const lock = {
    async acquire() {
      if (held) return null
      held = 'run-1'
      return held
    },
    async renew() {
      renewCount++
      return true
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

  held = null
  await runInsightsSyncWithLock(async ({ renewLease }) => {
    await renewLease()
    return { accounts: [], inserted: 0 }
  }, lock)
  assert.equal(renewCount, 1)
})

test('errorSnapshot and skippedTikTokSnapshot shapes', () => {
  const err = errorSnapshot('p', 'a', classifyInsightsError(new MetaApiError(190, 'expired')))
  assert.equal(err.status, 'error')
  assert.equal(err.views, null)
  const skip = skippedTikTokSnapshot('p', 'a')
  assert.equal(skip.status, 'skipped')
  assert.equal(skip.error_code, 'unsupported_platform')
})

test('selectPostsForSync: never-captured outside lookback stays eligible when listed', () => {
  const now = new Date('2026-12-09T12:00:00Z')
  const oldUncaptured = post({
    id: 'old-uncaptured',
    account_id: 'acc-ig-1',
    published_at: new Date('2025-01-01T12:00:00Z').toISOString(),
  })
  const fresh = post({ id: 'fresh', account_id: 'acc-ig-1', published_at: now.toISOString() })
  const selected = selectPostsForSync([oldUncaptured, fresh], new Set(), now, 90, 80)
  assert.ok(selected.some((p) => p.id === 'old-uncaptured'))
  assert.ok(selected.some((p) => p.id === 'fresh'))
})

test('selectPostsForSync: prefers uncaptured over lookback when cap is full (80 captured + 1 old)', () => {
  const now = new Date('2026-12-09T12:00:00Z')
  const lookbackCaptured = Array.from({ length: 80 }, (_, i) =>
    post({
      id: `cap-${i}`,
      account_id: 'acc-ig-1',
      published_at: new Date(now.getTime() - i * 60 * 60 * 1000).toISOString(),
    }),
  )
  const oldUncaptured = post({
    id: 'old-uncaptured',
    account_id: 'acc-ig-1',
    published_at: new Date('2025-01-01T12:00:00Z').toISOString(),
  })
  const already = new Set(lookbackCaptured.map((p) => p.id))
  const selected = selectPostsForSync(
    [...lookbackCaptured, oldUncaptured],
    already,
    now,
    90,
    80,
  )
  assert.equal(selected.length, 80)
  const selectedHasOld = selected.some((p) => p.id === 'old-uncaptured')
  assert.equal(selectedHasOld, true)
  assert.equal(selected[0]?.id, 'old-uncaptured')
})

test('selectPostsForSync: skips lookback re-fetch when latest snapshot is media_not_found', () => {
  const now = new Date('2026-12-09T12:00:00Z')
  const gone = post({ id: 'gone', account_id: 'acc-ig-1', published_at: now.toISOString() })
  const okPost = post({ id: 'ok-post', account_id: 'acc-ig-1', published_at: now.toISOString() })
  const already = new Set(['gone', 'ok-post'])
  const selected = selectPostsForSync([gone, okPost], already, now, 90, 80, {
    terminalErrorPostIds: new Set(['gone']),
  })
  assert.deepEqual(
    selected.map((p) => p.id),
    ['ok-post'],
  )
})

test('permalinkUrlCandidates: www / bare / trailing slash variants for content_log .in', () => {
  const c = permalinkUrlCandidates('https://www.instagram.com/reel/ABC/')
  assert.ok(c.includes('https://www.instagram.com/reel/ABC/'))
  assert.ok(c.includes('https://instagram.com/reel/ABC'))
  assert.ok(c.includes('https://www.instagram.com/reel/ABC'))
  assert.ok(c.includes('https://instagram.com/reel/ABC/'))
  assert.deepEqual(permalinkUrlCandidates(null), [])
})

test('permalinkPathNeedle / escapeIlikePattern: path for ilike; rejects bare hosts', () => {
  assert.equal(permalinkPathNeedle('https://www.instagram.com/reel/ABC/?igsh=xyz'), '/reel/ABC')
  assert.equal(permalinkPathNeedle('http://instagram.com/p/Short/#frag'), '/p/Short')
  assert.equal(permalinkPathNeedle('https://instagram.com/'), null)
  assert.equal(permalinkPathNeedle(null), null)
  // Reject PostgREST `.or()` separators / non-shortcode chars; matched segment only.
  assert.equal(permalinkPathNeedle('https://instagram.com/reel/AB,C'), null)
  assert.equal(permalinkPathNeedle('https://instagram.com/reel/AB.C'), null)
  assert.equal(permalinkPathNeedle('https://instagram.com/reel/AB(C)'), null)
  assert.equal(permalinkPathNeedle('https://instagram.com/reel/ABC/extra'), null)
  assert.equal(
    permalinkPathNeedle('https://instagram.com/stories/username/12345'),
    '/stories/username/12345',
  )
  assert.equal(
    permalinkPathNeedle('https://www.instagram.com/stories/user.name/12345/?igsh=xyz'),
    '/stories/user.name/12345',
  )
  assert.equal(permalinkPathNeedle('https://instagram.com/stories/user,name/12345'), null)
  assert.equal(permalinkPathNeedle('https://instagram.com/stories/username/12(345)'), null)
  assert.equal(permalinkPathNeedle('https://instagram.com/stories/username/"12345"'), null)
  assert.equal(escapeIlikePattern('a%b_c\\d'), 'a\\%b\\_c\\\\d')

  // Path-loaded content_log row with query string still matches via normalizePermalink
  const logWithQuery = {
    id: 'log-q',
    topic: 'Tema',
    category: 'tech',
    summary: null,
    notes: null,
    instagram_url: 'https://www.instagram.com/reel/ABC/?igsh=share_token',
    blog_url: null,
  }
  assert.equal(
    matchContentLog('https://instagram.com/reel/ABC/', [logWithQuery])?.id,
    'log-q',
  )
})

test('classifyInsightsError: AbortSignal timeout/abort is non-fatal meta_error', () => {
  const timeout = Object.assign(new Error('The operation was aborted due to timeout'), {
    name: 'TimeoutError',
  })
  const aborted = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })
  assert.equal(isAbortOrTimeoutError(timeout), true)
  assert.equal(isAbortOrTimeoutError(aborted), true)
  assert.equal(isAbortOrTimeoutError(new Error('other')), false)

  const classified = classifyInsightsError(timeout)
  assert.equal(classified.error_code, 'meta_error')
  assert.equal(classified.fatal, false)
  assert.match(classified.error_message, /tiempo de espera/)
})

test('syncSocialPostInsights: fatal auth does not insert placeholders for unattempted posts', async () => {
  const insertedIds: string[] = []
  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => [igAccount()],
    listPublishedPosts: async () => [
      post({ id: 'attempted', account_id: 'acc-ig-1', published_media_id: 'm1' }),
      post({ id: 'outside-lookback-uncaptured', account_id: 'acc-ig-1', published_media_id: 'm2' }),
      post({ id: 'also-unattempted', account_id: 'acc-ig-1', published_media_id: 'm3' }),
    ],
    listPostIdsWithSnapshots: async () => emptyPresence(),
    insertSnapshots: async (rows) => {
      for (const r of rows) insertedIds.push(r.post_id)
      return rows.length
    },
    decrypt: () => 'plain-token',
    concurrency: 1,
    fetchInsights: async () => {
      throw new MetaApiError(190, 'Error validating access token: Session has expired')
    },
  }
  const summary = await syncSocialPostInsights(deps)
  assert.equal(summary.accounts[0].error_code, 'token_expired')
  assert.equal(summary.accounts[0].errors, 1)
  assert.deepEqual(insertedIds, ['attempted'])
  assert.ok(!insertedIds.includes('outside-lookback-uncaptured'))
  assert.ok(!insertedIds.includes('also-unattempted'))
})

test('syncSocialPostInsights: time budget stops before starting more Meta calls; partial summary', async () => {
  let metaCalls = 0
  let t = new Date('2026-12-09T12:00:00.000Z').getTime()
  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => [igAccount(), cadenza()],
    listPublishedPosts: async (id) => [
      post({ id: `p-${id}-1`, account_id: id, published_media_id: 'm1' }),
      post({ id: `p-${id}-2`, account_id: id, published_media_id: 'm2' }),
    ],
    listPostIdsWithSnapshots: async () => emptyPresence(),
    insertSnapshots: async (rows) => rows.length,
    decrypt: () => 'plain-token',
    concurrency: 1,
    now: () => new Date(t),
    deadlineAt: new Date('2026-12-09T12:00:00.100Z'),
    fetchInsights: async () => {
      metaCalls++
      t += 200 // push clock past deadline after first Meta call
      return { media_id: 'm', media_type: 'reel', metrics: { views: 1 } }
    },
  }
  const summary = await syncSocialPostInsights(deps)
  assert.equal(summary.partial, true)
  assert.equal(summary.stop_reason, 'time_budget')
  // First account may finish or stop mid-batches; second account must not start Meta.
  assert.ok(metaCalls >= 1)
  assert.ok(metaCalls <= 2)
  assert.ok(summary.accounts.length >= 1)
  assert.ok(summary.accounts.length <= 2)
})

test('syncSocialPostInsights: lease renew failure mid-account stops Meta and reports partial', async () => {
  let metaCalls = 0
  let renewCalls = 0
  const posts = Array.from({ length: 12 }, (_, i) =>
    post({ id: `p${i}`, account_id: 'acc-ig-1', published_media_id: `m${i}` }),
  )
  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => [igAccount(), cadenza()],
    listPublishedPosts: async (id) =>
      id === 'acc-ig-1'
        ? posts
        : [post({ id: 'cad-1', account_id: id, published_media_id: 'mc' })],
    listPostIdsWithSnapshots: async () => emptyPresence(),
    insertSnapshots: async (rows) => rows.length,
    decrypt: () => 'plain-token',
    concurrency: 1,
    renewLease: async () => {
      renewCalls++
      // Fail on the first mid-batch renew (every LEASE_RENEW_EVERY_BATCHES batches).
      if (renewCalls >= 1) throw new InsightsSyncLeaseLostError()
    },
    fetchInsights: async () => {
      metaCalls++
      return { media_id: 'm', media_type: 'reel', metrics: { views: 1 } }
    },
  }
  const summary = await syncSocialPostInsights(deps)
  assert.equal(summary.partial, true)
  assert.equal(summary.stop_reason, 'lease_lost')
  assert.ok(metaCalls < posts.length)
  assert.ok(metaCalls >= LEASE_RENEW_EVERY_BATCHES)
  // Second account must not run Meta after lease lost.
  assert.equal(summary.accounts.length, 1)
})

test('runInsightsSyncWithLock: renewLease throws InsightsSyncLeaseLostError when renew returns false', async () => {
  const lock = {
    async acquire() {
      return 'run-lease'
    },
    async renew() {
      return false
    },
    async release() {},
  }
  await assert.rejects(
    () =>
      runInsightsSyncWithLock(async ({ renewLease }) => {
        await renewLease()
        return { accounts: [], inserted: 0 }
      }, lock),
    (err: unknown) => err instanceof InsightsSyncLeaseLostError,
  )
})

test('syncSocialPostInsights: retention purge runs after sync and is non-fatal on error', async () => {
  let purged = false
  const depsOk: InsightsSyncDeps = {
    listActiveAccounts: async () => [],
    listPublishedPosts: async () => [],
    listPostIdsWithSnapshots: async () => emptyPresence(),
    insertSnapshots: async (rows) => rows.length,
    decrypt: () => 'x',
    fetchInsights: async () => {
      throw new Error('unused')
    },
    purgeOldSnapshots: async () => {
      purged = true
      return 3
    },
  }
  const summary = await syncSocialPostInsights(depsOk)
  assert.equal(purged, true)
  assert.equal(summary.inserted, 0)

  let purgeCalls = 0
  const depsFail: InsightsSyncDeps = {
    ...depsOk,
    purgeOldSnapshots: async () => {
      purgeCalls++
      throw new Error('purge boom')
    },
  }
  const summary2 = await syncSocialPostInsights(depsFail)
  assert.equal(purgeCalls, 1)
  assert.equal(summary2.inserted, 0)
})

test('syncSocialPostInsights: backfills missing reel thumbnails even when insights already exist', async () => {
  const stored: string[] = []
  const thumbFetches: string[] = []
  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => [igAccount()],
    listPublishedPosts: async () => [
      post({
        id: 'already-ok',
        account_id: 'acc-ig-1',
        published_media_id: 'm-ok',
        thumbnail_url: null,
      }),
      post({
        id: 'has-thumb',
        account_id: 'acc-ig-1',
        published_media_id: 'm-has',
        thumbnail_url: 'https://cdn.example.com/thumbnails/has.jpg',
      }),
    ],
    // Both posts already captured — insights selection empty for lookback if outside window,
    // but with fresh published_at they would refresh. Mark as captured + force onlyUncaptured-like
    // by using terminal? Simpler: mark captured and set published_at far in the past so selectPostsForSync
    // skips lookback refresh; thumbnail backfill still runs.
    listPostIdsWithSnapshots: async () => capturedPresence('already-ok', 'has-thumb'),
    insertSnapshots: async (rows) => rows.length,
    decrypt: () => 'plain-token',
    concurrency: 2,
    fetchInsights: async () => {
      throw new Error('insights should not be called for old captured posts')
    },
    fetchMediaThumbnailUrl: async (_account, _token, mediaId) => {
      thumbFetches.push(mediaId)
      return `https://cdn.instagram.com/thumb/${mediaId}.jpg`
    },
    storePostThumbnail: async (postId, sourceUrl) => {
      stored.push(`${postId}|${sourceUrl}`)
      return `https://storage.example/thumbnails/${postId}.jpg`
    },
  }
  // Override published_at to outside lookback so insights refresh is skipped.
  const old = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000).toISOString()
  deps.listPublishedPosts = async () => [
    post({
      id: 'already-ok',
      account_id: 'acc-ig-1',
      published_media_id: 'm-ok',
      published_at: old,
      thumbnail_url: null,
    }),
    post({
      id: 'has-thumb',
      account_id: 'acc-ig-1',
      published_media_id: 'm-has',
      published_at: old,
      thumbnail_url: 'https://cdn.example.com/thumbnails/has.jpg',
    }),
  ]

  const summary = await syncSocialPostInsights(deps)
  assert.equal(summary.inserted, 0)
  assert.deepEqual(thumbFetches, ['m-ok'])
  assert.equal(stored.length, 1)
  assert.ok(stored[0].startsWith('already-ok|'))
})

test('syncSocialPostInsights: soft thumbnail store failure does not fail the sync', async () => {
  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => [igAccount()],
    listPublishedPosts: async () => [
      post({ id: 'p1', account_id: 'acc-ig-1', published_media_id: 'm1', thumbnail_url: null }),
    ],
    listPostIdsWithSnapshots: async () => emptyPresence(),
    insertSnapshots: async (rows) => rows.length,
    decrypt: () => 'plain-token',
    concurrency: 1,
    fetchInsights: async () => ({ media_id: 'm1', media_type: 'reel', metrics: { views: 9 } }),
    fetchMediaThumbnailUrl: async () => 'https://cdn.instagram.com/t.jpg',
    storePostThumbnail: async () => {
      throw new Error('storage boom')
    },
  }
  const summary = await syncSocialPostInsights(deps)
  assert.equal(summary.inserted, 1)
  assert.equal(summary.accounts[0].ok, 1)
  assert.equal(summary.accounts[0].errors, 0)
})

test('mergePublishedPostRows: uncaptured without thumbnail_url must not clobber lookback thumb', () => {
  const STORED = 'https://xyz.supabase.co/storage/v1/object/public/gaveho-social/thumbnails/a.jpg'
  const merged = mergePublishedPostRows([
    // lookback first (has thumb)
    {
      id: 'reel-1',
      account_id: 'acc-ig-1',
      platform: 'instagram',
      media_type: 'reel',
      published_media_id: 'm1',
      published_at: '2026-12-01T00:00:00Z',
      published_permalink: 'https://www.instagram.com/reel/ABC/',
      thumbnail_url: STORED,
    },
    // uncaptured RPC row — no thumbnail_url field (undefined → null in normalize)
    {
      id: 'reel-1',
      account_id: 'acc-ig-1',
      platform: 'instagram',
      media_type: 'reel',
      published_media_id: 'm1',
      published_at: '2026-12-01T00:00:00Z',
      published_permalink: 'https://www.instagram.com/reel/ABC/',
      // intentionally omit thumbnail_url (RPC does not return it)
    },
  ])
  assert.equal(merged.length, 1)
  assert.equal(merged[0].thumbnail_url, STORED)
})

test('mergePublishedPostRows: later non-null thumb wins over earlier null', () => {
  const STORED = 'https://cdn.example.com/thumbnails/b.jpg'
  const merged = mergePublishedPostRows([
    {
      id: 'r',
      account_id: 'a',
      platform: 'instagram',
      media_type: 'reel',
      published_media_id: 'm',
      published_at: null,
      published_permalink: null,
      thumbnail_url: null,
    },
    {
      id: 'r',
      account_id: 'a',
      platform: 'instagram',
      media_type: 'reel',
      published_media_id: 'm',
      published_at: null,
      published_permalink: null,
      thumbnail_url: STORED,
    },
  ])
  assert.equal(merged[0].thumbnail_url, STORED)
})

test('syncSocialPostInsights: Graph-null thumbnail marks skip (no infinite retry)', async () => {
  const skipped: string[] = []
  const stored: string[] = []
  const old = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000).toISOString()
  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => [igAccount()],
    listPublishedPosts: async () => [
      post({
        id: 'no-graph-thumb',
        account_id: 'acc-ig-1',
        published_media_id: 'm-null',
        published_at: old,
        thumbnail_url: null,
      }),
    ],
    listPostIdsWithSnapshots: async () => capturedPresence('no-graph-thumb'),
    insertSnapshots: async (rows) => rows.length,
    decrypt: () => 'plain-token',
    concurrency: 1,
    fetchInsights: async () => {
      throw new Error('insights should not run')
    },
    fetchMediaThumbnailUrl: async () => null,
    storePostThumbnail: async (postId, url) => {
      stored.push(`${postId}|${url}`)
      return url
    },
    markThumbnailSkipped: async (postId) => {
      skipped.push(postId)
    },
  }
  const summary = await syncSocialPostInsights(deps)
  assert.equal(summary.inserted, 0)
  assert.deepEqual(skipped, ['no-graph-thumb'])
  assert.equal(stored.length, 0)
  assert.equal(THUMBNAIL_UNAVAILABLE_MARKER.startsWith('skipped:'), true)
})

test('syncSocialPostInsights: thumbnail backfill renews lease on batch cadence', async () => {
  let renewals = 0
  const old = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000).toISOString()
  // 4 posts, concurrency 1, renew every 3 batches → renew once after batch 3 while more remain.
  const posts = Array.from({ length: 4 }, (_, i) =>
    post({
      id: `thumb-${i}`,
      account_id: 'acc-ig-1',
      published_media_id: `m-${i}`,
      published_at: old,
      thumbnail_url: null,
    }),
  )
  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => [igAccount()],
    listPublishedPosts: async () => posts,
    listPostIdsWithSnapshots: async () => capturedPresence(...posts.map((p) => p.id)),
    insertSnapshots: async (rows) => rows.length,
    decrypt: () => 'plain-token',
    concurrency: 1,
    fetchInsights: async () => {
      throw new Error('insights should not run')
    },
    fetchMediaThumbnailUrl: async (_a, _t, mediaId) =>
      `https://scontent.cdninstagram.com/${mediaId}.jpg`,
    storePostThumbnail: async (postId) => `https://storage.example/thumbnails/${postId}.jpg`,
    renewLease: async () => {
      renewals++
    },
  }
  await syncSocialPostInsights(deps)
  assert.ok(LEASE_RENEW_EVERY_BATCHES >= 1)
  // Mid-backfill renew (after batch 3 with more remaining) + post-account renew.
  assert.equal(renewals, 2)
})

test('classifyInsightsError: Story code 10 not enough viewers is non-fatal story_insufficient_viewers', () => {
  const classified = classifyInsightsError(
    new MetaApiError(10, '(#10) Not enough viewers for the media to show insights'),
  )
  assert.equal(classified.error_code, 'story_insufficient_viewers')
  assert.equal(classified.fatal, false)
})

test('mapMetricsToSnapshot persists Story columns', () => {
  const row = mapMetricsToSnapshot('story-1', 'acc-1', {
    media_id: 'm',
    media_type: 'story',
    metrics: {
      views: 50,
      reach: 40,
      replies: 2,
      shares: 1,
      navigation: 10,
      taps_forward: 6,
      taps_back: 1,
      exits: 2,
      swipe_forward: 1,
      follows: 3,
      profile_visits: 4,
    },
  })
  assert.equal(row.replies, 2)
  assert.equal(row.taps_forward, 6)
  assert.equal(row.exits, 2)
  assert.equal(row.follows, 3)
  assert.equal(row.profile_visits, 4)
})

test('classifyStorySyncAction: cadence windows, force, finalized, missing media id', () => {
  const publishedAt = '2026-12-20T00:00:00.000Z'
  const base = {
    publishedAt,
    publishedMediaId: 'media-1',
    latestSnapshot: null as { captured_at: string } | null,
    finalizedAt: null as string | null,
    force: false,
  }
  const at = (iso: string) => new Date(iso)

  assert.equal(
    classifyStorySyncAction({ ...base, finalizedAt: '2026-12-21T00:00:00.000Z', now: at('2026-12-20T01:00:00.000Z') }),
    'skip_finalized',
  )
  assert.equal(
    classifyStorySyncAction({ ...base, publishedMediaId: null, now: at('2026-12-20T01:00:00.000Z') }),
    'skip_no_media_id',
  )
  assert.equal(classifyStorySyncAction({ ...base, now: at('2026-12-20T00:20:00.000Z') }), 'wait')
  assert.equal(
    classifyStorySyncAction({ ...base, force: true, now: at('2026-12-20T00:20:00.000Z') }),
    'sync',
  )

  // 30 min – 20 h: sync if never captured or last capture >= 2 h
  assert.equal(classifyStorySyncAction({ ...base, now: at('2026-12-20T01:00:00.000Z') }), 'sync')
  assert.equal(
    classifyStorySyncAction({
      ...base,
      latestSnapshot: { captured_at: '2026-12-20T00:40:00.000Z' },
      now: at('2026-12-20T02:00:00.000Z'),
    }),
    'wait',
  )
  assert.equal(
    classifyStorySyncAction({
      ...base,
      latestSnapshot: { captured_at: '2026-12-20T00:40:00.000Z' },
      now: at('2026-12-20T02:40:00.000Z'),
    }),
    'sync',
  )

  // 20 h – 23 h 45 m: 30 min interval
  assert.equal(
    classifyStorySyncAction({
      ...base,
      latestSnapshot: { captured_at: '2026-12-20T19:50:00.000Z' },
      now: at('2026-12-20T20:10:00.000Z'),
    }),
    'wait',
  )
  assert.equal(
    classifyStorySyncAction({
      ...base,
      latestSnapshot: { captured_at: '2026-12-20T19:50:00.000Z' },
      now: at('2026-12-20T20:20:00.000Z'),
    }),
    'sync',
  )

  // 23 h 45 m – 24 h: last live poll; never finalize while the Story is still live
  assert.equal(
    classifyStorySyncAction({
      ...base,
      latestSnapshot: { captured_at: '2026-12-20T23:40:00.000Z' },
      now: at('2026-12-20T23:50:00.000Z'),
    }),
    'wait',
  )
  assert.equal(
    classifyStorySyncAction({
      ...base,
      latestSnapshot: { captured_at: '2026-12-20T23:10:00.000Z' },
      now: at('2026-12-20T23:50:00.000Z'),
    }),
    'final_sync',
  )
  assert.equal(
    classifyStorySyncAction({
      ...base,
      latestSnapshot: { captured_at: '2026-12-20T23:30:00.000Z' },
      now: at('2026-12-20T23:50:00.000Z'),
    }),
    'final_sync',
  )
  assert.equal(
    classifyStorySyncAction({
      ...base,
      latestSnapshot: { captured_at: '2026-12-20T23:45:00.000Z' },
      now: at('2026-12-20T23:50:00.000Z'),
    }),
    'wait',
  )
  for (const capturedAt of [null, '2026-12-20T23:30:00.000Z', '2026-12-20T23:45:00.000Z']) {
    assert.notEqual(
      classifyStorySyncAction({
        ...base,
        latestSnapshot: capturedAt ? { captured_at: capturedAt } : null,
        now: at('2026-12-20T23:50:00.000Z'),
      }),
      'finalize',
    )
  }
  assert.equal(
    classifyStorySyncAction({
      ...base,
      latestSnapshot: { captured_at: '2026-12-20T23:45:00.000Z' },
      now: at('2026-12-20T23:50:00.000Z'),
      force: true,
    }),
    'final_sync',
  )

  // 24 h – 24 h 30 m grace: recent capture still classifies as finalize so the loop retries Meta
  assert.equal(
    classifyStorySyncAction({
      ...base,
      latestSnapshot: { captured_at: '2026-12-21T00:00:00.000Z' },
      now: at('2026-12-21T00:10:00.000Z'),
    }),
    'finalize',
  )
  assert.equal(classifyStorySyncAction({ ...base, now: at('2026-12-21T00:30:00.000Z') }), 'finalize')
})

test('shouldInsertStoryFailureSnapshot: never overwrite a prior ok Story snapshot', () => {
  assert.equal(shouldInsertStoryFailureSnapshot(true), false)
  assert.equal(shouldInsertStoryFailureSnapshot(false), true)
  const skipped = skippedStorySnapshot('p', 'a', 'story_expired')
  assert.equal(skipped.status, 'skipped')
  assert.equal(skipped.error_code, 'story_expired')
})

function storyCaptureDeps(over: Partial<StoryCaptureDeps> & { stories: SyncPost[] }): StoryCaptureDeps {
  const inserted: Array<{ status: string; error_code: string | null }> = []
  const finalized: string[] = []
  const deps: StoryCaptureDeps = {
    listActiveStories: async () =>
      over.stories.map((s) => ({
        ...s,
        story_metrics_finalized_at: s.story_metrics_finalized_at ?? null,
      })),
    loadLatestSnapshot: async () => null,
    hasOkSnapshot: async () => false,
    loadAccount: async () => igAccount(),
    fetchInsights: async () => ({
      media_id: 'm',
      media_type: 'story',
      metrics: { views: 12, reach: 10, replies: 1, navigation: 4, taps_forward: 3, exits: 1 },
    }),
    insertSnapshots: async (rows) => {
      for (const r of rows) inserted.push({ status: r.status, error_code: r.error_code })
      return rows.length
    },
    finalizeStoryMetrics: async (id) => {
      finalized.push(id)
    },
    decrypt: () => 'token',
    ...over,
  }
  ;(deps as StoryCaptureDeps & { _inserted: typeof inserted; _finalized: typeof finalized })._inserted =
    inserted
  ;(deps as StoryCaptureDeps & { _inserted: typeof inserted; _finalized: typeof finalized })._finalized =
    finalized
  return deps
}

test('syncActiveStoryInsights: empty list returns immediately', async () => {
  const deps = storyCaptureDeps({ stories: [] })
  const summary = await syncActiveStoryInsights({
    maxDurationMs: 30_000,
    now: new Date('2026-12-20T02:00:00.000Z'),
    deps,
  })
  assert.equal(summary.scanned, 0)
  assert.equal(summary.synced, 0)
})

test('syncActiveStoryInsights: expire with prior ok does not insert error/skipped', async () => {
  const story = post({
    id: 'story-ok',
    account_id: 'acc-ig-1',
    media_type: 'story',
    published_media_id: 'ms',
    published_at: '2026-12-19T00:00:00.000Z',
  })
  const deps = storyCaptureDeps({
    stories: [story],
    hasOkSnapshot: async () => true,
    loadLatestSnapshot: async () => ({ captured_at: '2026-12-19T20:00:00.000Z', status: 'ok' }),
  })
  const summary = await syncActiveStoryInsights({
    maxDurationMs: 30_000,
    now: new Date('2026-12-20T01:00:00.000Z'),
    deps,
  })
  const bag = deps as StoryCaptureDeps & {
    _inserted: Array<{ status: string }>
    _finalized: string[]
  }
  assert.equal(summary.finalized, 1)
  assert.deepEqual(bag._inserted, [])
  assert.deepEqual(bag._finalized, ['story-ok'])
})

test('syncActiveStoryInsights: expire without ok inserts story_expired skipped row', async () => {
  const story = post({
    id: 'story-none',
    account_id: 'acc-ig-1',
    media_type: 'story',
    published_media_id: 'ms',
    published_at: '2026-12-19T00:00:00.000Z',
  })
  const deps = storyCaptureDeps({
    stories: [story],
    hasOkSnapshot: async () => false,
    loadLatestSnapshot: async () => null,
  })
  const summary = await syncActiveStoryInsights({
    maxDurationMs: 30_000,
    now: new Date('2026-12-20T01:00:00.000Z'),
    deps,
  })
  const bag = deps as StoryCaptureDeps & {
    _inserted: Array<{ status: string; error_code: string | null }>
    _finalized: string[]
  }
  assert.equal(summary.finalized, 1)
  assert.equal(bag._inserted[0]?.error_code, 'story_expired')
  assert.deepEqual(bag._finalized, ['story-none'])
})

test('syncActiveStoryInsights: insufficient viewers keeps finalized_at null and preserves ok', async () => {
  const story = post({
    id: 'story-low',
    account_id: 'acc-ig-1',
    media_type: 'story',
    published_media_id: 'ms',
    published_at: '2026-12-20T00:00:00.000Z',
  })
  const withOk = storyCaptureDeps({
    stories: [story],
    hasOkSnapshot: async () => true,
    fetchInsights: async () => {
      throw new MetaApiError(10, '(#10) Not enough viewers for the media to show insights')
    },
  })
  const summaryOk = await syncActiveStoryInsights({
    maxDurationMs: 30_000,
    now: new Date('2026-12-20T02:00:00.000Z'),
    deps: withOk,
  })
  const bagOk = withOk as StoryCaptureDeps & { _inserted: unknown[]; _finalized: string[] }
  assert.equal(summaryOk.finalized, 0)
  assert.deepEqual(bagOk._inserted, [])
  assert.deepEqual(bagOk._finalized, [])

  const noOk = storyCaptureDeps({
    stories: [story],
    hasOkSnapshot: async () => false,
    fetchInsights: async () => {
      throw new MetaApiError(10, '(#10) Not enough viewers for the media to show insights')
    },
  })
  await syncActiveStoryInsights({
    maxDurationMs: 30_000,
    now: new Date('2026-12-20T02:00:00.000Z'),
    deps: noOk,
  })
  const bagNo = noOk as StoryCaptureDeps & {
    _inserted: Array<{ error_code: string | null }>
    _finalized: string[]
  }
  assert.equal(bagNo._inserted[0]?.error_code, 'story_insufficient_viewers')
  assert.deepEqual(bagNo._finalized, [])
})

test('syncSocialPostInsights: Story age >= 24h30m is finalized without a Meta fetch', async () => {
  const inserted: InsightsSnapshotInsert[] = []
  const finalized: string[] = []
  let metaCalls = 0
  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => [igAccount()],
    listPublishedPosts: async () => [
      post({
        id: 'story-daily',
        account_id: 'acc-ig-1',
        media_type: 'story',
        published_media_id: 'ms',
        published_at: '2026-12-20T00:00:00.000Z',
      }),
    ],
    listPostIdsWithSnapshots: async () => capturedPresence('story-daily'),
    insertSnapshots: async (rows) => {
      inserted.push(...rows)
      return rows.length
    },
    hasOkSnapshot: async () => true,
    finalizeStoryMetrics: async (id) => {
      finalized.push(id)
    },
    decrypt: () => 'plain-token',
    fetchInsights: async () => {
      metaCalls++
      throw new Error('stories past 24h30m must not call Meta')
    },
    now: () => new Date('2026-12-21T00:30:00.000Z'),
  }
  const summary = await syncSocialPostInsights(deps)
  assert.equal(metaCalls, 0)
  assert.equal(inserted.length, 0)
  assert.deepEqual(finalized, ['story-daily'])
  assert.equal(summary.accounts[0]?.ok, 0)
})

test('syncActiveStoryInsights: 23h50 live Story with capture at 23h30 attempts final_sync', async () => {
  let fetches = 0
  const deps = storyCaptureDeps({
    stories: [
      post({
        id: 'story-last-live',
        account_id: 'acc-ig-1',
        media_type: 'story',
        published_media_id: 'ms',
        published_at: '2026-12-20T00:00:00.000Z',
      }),
    ],
    loadLatestSnapshot: async () => ({ captured_at: '2026-12-20T23:30:00.000Z', status: 'ok' }),
    fetchInsights: async () => {
      fetches++
      return { media_id: 'ms', media_type: 'story', metrics: { views: 21, reach: 16 } }
    },
  })
  const summary = await syncActiveStoryInsights({
    maxDurationMs: 30_000,
    now: new Date('2026-12-20T23:50:00.000Z'),
    deps,
  })
  const bag = deps as StoryCaptureDeps & { _finalized: string[] }
  assert.equal(fetches, 1)
  assert.equal(summary.synced, 1)
  assert.equal(summary.finalized, 0)
  assert.deepEqual(bag._finalized, [])
})

test('syncActiveStoryInsights: 23h50 live Story captured 5 min ago waits without finalizing', async () => {
  let fetches = 0
  const deps = storyCaptureDeps({
    stories: [
      post({
        id: 'story-last-wait',
        account_id: 'acc-ig-1',
        media_type: 'story',
        published_media_id: 'ms',
        published_at: '2026-12-20T00:00:00.000Z',
      }),
    ],
    loadLatestSnapshot: async () => ({ captured_at: '2026-12-20T23:45:00.000Z', status: 'ok' }),
    fetchInsights: async () => {
      fetches++
      throw new Error('recent live Story capture must not call Meta')
    },
  })
  const summary = await syncActiveStoryInsights({
    maxDurationMs: 30_000,
    now: new Date('2026-12-20T23:50:00.000Z'),
    deps,
  })
  const bag = deps as StoryCaptureDeps & { _finalized: string[] }
  assert.equal(fetches, 0)
  assert.equal(summary.synced, 0)
  assert.equal(summary.finalized, 0)
  assert.deepEqual(bag._finalized, [])
})

test('syncSocialPostInsights: 23h50 live Story still fetches Meta and is not finalized', async () => {
  const inserted: InsightsSnapshotInsert[] = []
  const finalized: string[] = []
  let metaCalls = 0
  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => [igAccount()],
    listPublishedPosts: async () => [
      post({
        id: 'story-daily-live',
        account_id: 'acc-ig-1',
        media_type: 'story',
        published_media_id: 'ms',
        published_at: '2026-12-20T00:00:00.000Z',
      }),
    ],
    listPostIdsWithSnapshots: async () => capturedPresence('story-daily-live'),
    insertSnapshots: async (rows) => {
      inserted.push(...rows)
      return rows.length
    },
    hasOkSnapshot: async () => true,
    finalizeStoryMetrics: async (id) => {
      finalized.push(id)
    },
    decrypt: () => 'plain-token',
    fetchInsights: async () => {
      metaCalls++
      return { media_id: 'ms', media_type: 'story', metrics: { views: 22, reach: 17 } }
    },
    now: () => new Date('2026-12-20T23:50:00.000Z'),
  }
  const summary = await syncSocialPostInsights(deps)
  assert.equal(metaCalls, 1)
  assert.equal(inserted[0]?.status, 'ok')
  assert.deepEqual(finalized, [])
  assert.equal(summary.accounts[0]?.ok, 1)
})

test('syncSocialPostInsights: Story in 24h–24h30m grace window attempts one Meta fetch then finalizes', async () => {
  const inserted: InsightsSnapshotInsert[] = []
  const finalized: string[] = []
  let metaCalls = 0
  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => [igAccount()],
    listPublishedPosts: async () => [
      post({
        id: 'story-grace',
        account_id: 'acc-ig-1',
        media_type: 'story',
        published_media_id: 'ms',
        published_at: '2026-12-20T00:00:00.000Z',
      }),
    ],
    listPostIdsWithSnapshots: async () => capturedPresence('story-grace'),
    insertSnapshots: async (rows) => {
      inserted.push(...rows)
      return rows.length
    },
    hasOkSnapshot: async () => true,
    finalizeStoryMetrics: async (id) => {
      finalized.push(id)
    },
    decrypt: () => 'plain-token',
    fetchInsights: async () => {
      metaCalls++
      return { media_id: 'ms', media_type: 'story', metrics: { views: 18, reach: 14 } }
    },
    now: () => new Date('2026-12-21T00:10:00.000Z'),
  }
  const summary = await syncSocialPostInsights(deps)
  assert.equal(metaCalls, 1)
  assert.equal(inserted[0]?.status, 'ok')
  assert.equal(inserted[0]?.views, 18)
  assert.deepEqual(finalized, ['story-grace'])
  assert.equal(summary.accounts[0]?.ok, 1)
})

test('syncSocialPostInsights: grace-window transient Meta errors do not finalize the Story', async () => {
  const inserted: InsightsSnapshotInsert[] = []
  const finalized: string[] = []
  let metaCalls = 0
  const timeout = Object.assign(new Error('The operation was aborted due to timeout'), {
    name: 'TimeoutError',
  })
  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => [igAccount()],
    listPublishedPosts: async () => [
      post({
        id: 'story-grace-timeout',
        account_id: 'acc-ig-1',
        media_type: 'story',
        published_media_id: 'ms',
        published_at: '2026-12-20T00:00:00.000Z',
      }),
    ],
    listPostIdsWithSnapshots: async () => emptyPresence(),
    insertSnapshots: async (rows) => {
      inserted.push(...rows)
      return rows.length
    },
    hasOkSnapshot: async () => false,
    finalizeStoryMetrics: async (id) => {
      finalized.push(id)
    },
    decrypt: () => 'plain-token',
    fetchInsights: async () => {
      metaCalls++
      throw timeout
    },
    now: () => new Date('2026-12-21T00:12:00.000Z'),
  }
  await syncSocialPostInsights(deps)
  assert.equal(metaCalls, 1)
  assert.equal(inserted[0]?.error_code, 'meta_error')
  assert.deepEqual(finalized, [])
})

test('story insights migration is additive and recreates latest view + uncaptured RPC', () => {
  const sql = readFileSync(
    join(process.cwd(), 'supabase/migrations/20261221030000_gaveho_social_story_insights.sql'),
    'utf8',
  )
  assert.match(sql, /add column if not exists replies bigint null/)
  assert.match(sql, /story_metrics_finalized_at timestamptz null/)
  assert.match(sql, /gaveho_social_posts_active_stories_idx/)
  assert.match(sql, /security_invoker = true/)
  assert.match(sql, /revoke all on public.gaveho_social_post_insights_latest from public, anon, authenticated/)
  assert.match(sql, /grant select on public.gaveho_social_post_insights_latest to service_role/)
  assert.match(sql, /story_metrics_finalized_at is not null/)
  assert.match(sql, /grant execute on function public.gaveho_list_uncaptured_published_posts/)
  assert.match(sql, /select distinct on \(i\.post_id\)/)
  assert.match(sql, /join public\.gaveho_social_posts p on p\.id = i\.post_id/)
  assert.match(
    sql,
    /case when p\.media_type = 'story' and i\.status = 'ok' then 0 else 1 end/,
  )
  assert.match(sql, /create or replace function public\.gaveho_purge_old_insights_snapshots/)
  assert.match(sql, /security definer/)
  assert.match(sql, /set search_path = ''/)
  assert.match(sql, /newer_ok\.status = 'ok'/)
  assert.match(sql, /p\.media_type = 'story'/)
  assert.match(
    sql,
    /grant execute on function public\.gaveho_purge_old_insights_snapshots\(integer\)\s+to service_role/,
  )
})

test('interpretHasOkSnapshotQuery: DB error throws instead of returning false', () => {
  assert.equal(interpretHasOkSnapshotQuery(null, [{ id: 'ok-1' }]), true)
  assert.equal(interpretHasOkSnapshotQuery(null, []), false)
  assert.throws(
    () => interpretHasOkSnapshotQuery({ message: 'connection reset' }, null),
    /Could not check existing ok insights snapshot/,
  )
})

test('syncActiveStoryInsights: hasOkSnapshot error does not insert a failure snapshot', async () => {
  const story = post({
    id: 'story-lookup-fail',
    account_id: 'acc-ig-1',
    media_type: 'story',
    published_media_id: 'ms',
    published_at: '2026-12-20T00:00:00.000Z',
  })
  const inserted: InsightsSnapshotInsert[] = []
  const deps = storyCaptureDeps({
    stories: [story],
    hasOkSnapshot: async () => {
      throw new Error('ok lookup failed')
    },
    fetchInsights: async () => {
      throw new MetaApiError(1, 'temporary graph error')
    },
    insertSnapshots: async (rows) => {
      inserted.push(...rows)
      return rows.length
    },
  })
  const summary = await syncActiveStoryInsights({
    maxDurationMs: 30_000,
    now: new Date('2026-12-20T02:00:00.000Z'),
    deps,
  })
  assert.equal(inserted.length, 0)
  assert.equal(summary.errors, 1)
})

test('syncSocialPostInsights: hasOkSnapshot error skips Story failure insert', async () => {
  const inserted: InsightsSnapshotInsert[] = []
  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => [igAccount()],
    listPublishedPosts: async () => [
      post({
        id: 'story-daily-lookup',
        account_id: 'acc-ig-1',
        media_type: 'story',
        published_media_id: 'ms',
        published_at: '2026-12-20T00:00:00.000Z',
      }),
    ],
    listPostIdsWithSnapshots: async () => emptyPresence(),
    insertSnapshots: async (rows) => {
      inserted.push(...rows)
      return rows.length
    },
    hasOkSnapshot: async () => {
      throw new Error('ok lookup failed')
    },
    decrypt: () => 'plain-token',
    fetchInsights: async () => {
      throw new MetaApiError(1, 'temporary graph error')
    },
    now: () => new Date('2026-12-20T02:00:00.000Z'),
  }
  await syncSocialPostInsights(deps)
  assert.equal(inserted.length, 0)
})

test('dropShadowingStoryFailures: recheck drops Story failure rows when an ok snapshot appeared', async () => {
  const rows: InsightsSnapshotInsert[] = [
    errorSnapshot('story-1', 'acc-ig-1', classifyInsightsError(new MetaApiError(1, 'boom'))),
    errorSnapshot('reel-1', 'acc-ig-1', classifyInsightsError(new MetaApiError(1, 'boom'))),
  ]
  const kept = await dropShadowingStoryFailures(rows, new Set(['story-1']), async (id) => id === 'story-1')
  assert.deepEqual(
    kept.map((r) => r.post_id),
    ['reel-1'],
  )

  const dropped = await dropShadowingStoryFailures(rows, new Set(['story-1']), async () => {
    throw new Error('recheck failed')
  })
  assert.deepEqual(
    dropped.map((r) => r.post_id),
    ['reel-1'],
  )
})

test('syncSocialPostInsights: Story failure buffered then dropped if ok snapshot appears before insert', async () => {
  const inserted: InsightsSnapshotInsert[] = []
  let lookups = 0
  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => [igAccount()],
    listPublishedPosts: async () => [
      post({
        id: 'story-race',
        account_id: 'acc-ig-1',
        media_type: 'story',
        published_media_id: 'ms',
        published_at: '2026-12-20T00:00:00.000Z',
      }),
    ],
    listPostIdsWithSnapshots: async () => emptyPresence(),
    insertSnapshots: async (rows) => {
      inserted.push(...rows)
      return rows.length
    },
    hasOkSnapshot: async () => {
      lookups++
      // First lookup (during process) sees no ok; pre-insert recheck sees the concurrent ok row.
      return lookups > 1
    },
    decrypt: () => 'plain-token',
    fetchInsights: async () => {
      throw new MetaApiError(1, 'temporary graph error')
    },
    now: () => new Date('2026-12-20T02:00:00.000Z'),
  }
  await syncSocialPostInsights(deps)
  assert.ok(lookups >= 2)
  assert.equal(inserted.length, 0)
})

test('syncActiveStoryInsights: busy insights lock skips capture cleanly', async () => {
  let listed = 0
  let released = 0
  const deps = storyCaptureDeps({
    stories: [
      post({
        id: 'story-busy',
        account_id: 'acc-ig-1',
        media_type: 'story',
        published_media_id: 'ms',
        published_at: '2026-12-20T00:00:00.000Z',
      }),
    ],
    listActiveStories: async () => {
      listed++
      return []
    },
  })
  const summary = await syncActiveStoryInsights({
    maxDurationMs: 30_000,
    now: new Date('2026-12-20T02:00:00.000Z'),
    deps,
    lock: {
      acquire: async () => null,
      renew: async () => true,
      release: async () => {
        released++
      },
    },
  })
  assert.equal(summary.skippedBusy, true)
  assert.equal(summary.scanned, 0)
  assert.equal(listed, 0)
  assert.equal(released, 0)
})

test('syncActiveStoryInsights: acquires and releases the insights lock around capture', async () => {
  const events: string[] = []
  const deps = storyCaptureDeps({ stories: [] })
  const summary = await syncActiveStoryInsights({
    maxDurationMs: 30_000,
    now: new Date('2026-12-20T02:00:00.000Z'),
    deps,
    lock: {
      acquire: async (lease) => {
        events.push(`acquire:${lease}`)
        return 'story-run'
      },
      renew: async () => true,
      release: async (runId) => {
        events.push(`release:${runId}`)
      },
    },
  })
  assert.equal(summary.skippedBusy, undefined)
  assert.deepEqual(events, ['acquire:60', 'release:story-run'])
})

test('listActiveStories query scans soonest-expiry Stories and skips no-media / thumbnail columns', () => {
  const src = readFileSync(join(process.cwd(), 'src/lib/social/insights-sync.ts'), 'utf8')
  assert.equal(STORY_SCAN_LIMIT, 100)
  assert.equal(STORY_EXPIRED_SCAN_LIMIT, 25)
  assert.equal(STORY_META_FETCH_LIMIT, 15)
  assert.doesNotMatch(ACTIVE_STORY_SELECT, /thumbnail_url/)
  assert.match(src, /\.not\('published_media_id', 'is', null\)/)
  assert.match(src, /\.gte\('published_at', filter\.publishedAtGte\)/)
  assert.match(src, /published_at\.lt\.\$\{filter\.expiredBefore\},published_at\.is\.null/)
  assert.match(src, /\.order\('published_at', \{ ascending: true, nullsFirst: false \}\)/)
  assert.match(src, /limit: STORY_SCAN_LIMIT/)
  assert.match(src, /limit: STORY_EXPIRED_SCAN_LIMIT/)
})

test('loadActiveStoriesForCapture: live Stories stay ahead of >100 expired unfinalized rows', async () => {
  const now = new Date('2026-12-20T12:00:00.000Z')
  const liveCutoffMs = now.getTime() - STORY_FINALIZE_AFTER_MS
  const liveStory = {
    id: 'live-soonest',
    account_id: 'acc-ig-1',
    platform: 'instagram',
    media_type: 'story',
    published_media_id: 'm-live',
    published_at: new Date(now.getTime() - 23 * 60 * 60 * 1000).toISOString(),
    published_permalink: null,
    thumbnail_url: null,
    story_metrics_finalized_at: null,
  } satisfies ActiveStoryRow
  const expired = Array.from({ length: 120 }, (_, i) => ({
    id: `expired-${i}`,
    account_id: 'acc-ig-1',
    platform: 'instagram',
    media_type: 'story',
    published_media_id: `m-exp-${i}`,
    published_at: new Date(liveCutoffMs - (i + 1) * 60_000).toISOString(),
    published_permalink: null,
    thumbnail_url: null,
    story_metrics_finalized_at: null,
  })) satisfies ActiveStoryRow[]
  const nullPublished: ActiveStoryRow = {
    id: 'expired-null',
    account_id: 'acc-ig-1',
    platform: 'instagram',
    media_type: 'story',
    published_media_id: 'm-null',
    published_at: null,
    published_permalink: null,
    thumbnail_url: null,
    story_metrics_finalized_at: null,
  }
  const universe = [liveStory, ...expired, nullPublished]
  const scanned = await loadActiveStoriesForCapture({
    now,
    async query(filter) {
      const cutoff = filter.publishedAtGte ?? filter.expiredBefore ?? ''
      const matched = universe.filter((row) => {
        if (filter.publishedAtGte) {
          return Boolean(row.published_at && row.published_at >= cutoff)
        }
        return row.published_at == null || (row.published_at != null && row.published_at < cutoff)
      })
      matched.sort((a, b) => {
        if (a.published_at == null) return 1
        if (b.published_at == null) return -1
        return a.published_at.localeCompare(b.published_at)
      })
      return matched.slice(0, filter.limit)
    },
  })
  assert.equal(scanned[0]?.id, 'live-soonest')
  assert.ok(scanned.some((row) => row.id.startsWith('expired-')))
  assert.equal(
    scanned.filter((row) => row.id !== 'live-soonest').length,
    STORY_EXPIRED_SCAN_LIMIT,
  )
  assert.ok(scanned.findIndex((row) => row.id === 'live-soonest') === 0)
  assert.ok(scanned.slice(1).every((row) => row.id !== 'live-soonest'))
})

test('syncActiveStoryInsights: wait rows do not consume the Meta fetch cap', async () => {
  const now = new Date('2026-12-20T12:00:00.000Z')
  const waiters = Array.from({ length: 20 }, (_, i) =>
    post({
      id: `wait-${i}`,
      account_id: 'acc-ig-1',
      media_type: 'story',
      published_media_id: `mw-${i}`,
      published_at: '2026-12-20T11:50:00.000Z',
    }),
  )
  const due = Array.from({ length: 3 }, (_, i) =>
    post({
      id: `due-${i}`,
      account_id: 'acc-ig-1',
      media_type: 'story',
      published_media_id: `md-${i}`,
      published_at: '2026-12-20T08:00:00.000Z',
    }),
  )
  const fetched: string[] = []
  const deps = storyCaptureDeps({
    stories: [...due, ...waiters],
    fetchInsights: async (_account, _token, p) => {
      fetched.push(p.id)
      return { media_id: p.published_media_id ?? 'm', media_type: 'story', metrics: { views: 9, reach: 8 } }
    },
  })
  const summary = await syncActiveStoryInsights({
    maxDurationMs: 30_000,
    now,
    deps,
  })
  assert.deepEqual(fetched, ['due-0', 'due-1', 'due-2'])
  assert.equal(summary.synced, 3)
})

test('syncActiveStoryInsights: Meta fetch cap stops after STORY_META_FETCH_LIMIT Stories', async () => {
  const now = new Date('2026-12-20T12:00:00.000Z')
  const stories = Array.from({ length: STORY_META_FETCH_LIMIT + 3 }, (_, i) =>
    post({
      id: `due-${i}`,
      account_id: 'acc-ig-1',
      media_type: 'story',
      published_media_id: `md-${i}`,
      published_at: new Date(now.getTime() - (4 + i) * 60 * 60 * 1000).toISOString(),
    }),
  )
  let fetches = 0
  const deps = storyCaptureDeps({
    stories,
    fetchInsights: async () => {
      fetches++
      return { media_id: 'm', media_type: 'story', metrics: { views: 4, reach: 3 } }
    },
  })
  const summary = await syncActiveStoryInsights({
    maxDurationMs: 30_000,
    now,
    deps,
  })
  assert.equal(fetches, STORY_META_FETCH_LIMIT)
  assert.equal(summary.synced, STORY_META_FETCH_LIMIT)
  assert.equal(summary.partial, true)
})

test('syncActiveStoryInsights: fatal account error isolates that account only', async () => {
  const fetched: string[] = []
  const stories = [
    post({
      id: 'a1-first',
      account_id: 'acc-ig-1',
      media_type: 'story',
      published_media_id: 'm1',
      published_at: '2026-12-20T08:00:00.000Z',
    }),
    post({
      id: 'a1-second',
      account_id: 'acc-ig-1',
      media_type: 'story',
      published_media_id: 'm2',
      published_at: '2026-12-20T08:10:00.000Z',
    }),
    post({
      id: 'a2-first',
      account_id: 'acc-ig-2',
      media_type: 'story',
      published_media_id: 'm3',
      published_at: '2026-12-20T08:20:00.000Z',
    }),
  ]
  const deps = storyCaptureDeps({
    stories,
    loadAccount: async (id) => (id === 'acc-ig-2' ? cadenza() : igAccount()),
    fetchInsights: async (account, _token, p) => {
      fetched.push(p.id)
      if (account.id === 'acc-ig-1') {
        throw new MetaApiError(190, 'Error validating access token: Session has expired')
      }
      return { media_id: p.published_media_id ?? 'm', media_type: 'story', metrics: { views: 6, reach: 5 } }
    },
  })
  const summary = await syncActiveStoryInsights({
    maxDurationMs: 30_000,
    now: new Date('2026-12-20T12:00:00.000Z'),
    deps,
  })
  assert.deepEqual(fetched, ['a1-first', 'a2-first'])
  assert.equal(summary.synced, 1)
  assert.equal(summary.errors, 1)
})

test('preservePriorStoryOkSnapshot: keep prior breakdown and refuse all-null core metrics', () => {
  const prior: StoryOkSnapshotMetrics = {
    views: 40,
    reach: 30,
    taps_forward: 6,
    taps_back: 1,
    exits: 2,
    swipe_forward: 1,
  }
  const emptyCore = mapMetricsToSnapshot('s', 'a', {
    media_id: 'm',
    media_type: 'story',
    metrics: { replies: 1 },
  })
  assert.equal(preservePriorStoryOkSnapshot(emptyCore, prior), null)

  const missingBreakdown = mapMetricsToSnapshot('s', 'a', {
    media_id: 'm',
    media_type: 'story',
    metrics: { views: 41, reach: 31, navigation: 9 },
  })
  const merged = preservePriorStoryOkSnapshot(missingBreakdown, prior)
  assert.ok(merged)
  assert.equal(merged?.views, 41)
  assert.equal(merged?.taps_forward, 6)
  assert.equal(merged?.taps_back, 1)
  assert.equal(merged?.exits, 2)
  assert.equal(merged?.swipe_forward, 1)
})

test('preservePriorStoryOkSnapshot: per-field merge keeps every omitted Story metric', () => {
  const prior: StoryOkSnapshotMetrics = {
    views: 40,
    reach: 30,
    replies: 4,
    shares: 2,
    total_interactions: 11,
    navigation: 9,
    taps_forward: 6,
    taps_back: 1,
    exits: 2,
    swipe_forward: 1,
    follows: 3,
    profile_visits: 5,
  }
  const partial = mapMetricsToSnapshot('s', 'a', {
    media_id: 'm',
    media_type: 'story',
    metrics: { views: 41, taps_forward: 7 },
  })
  const merged = preservePriorStoryOkSnapshot(partial, prior)
  assert.ok(merged)
  assert.equal(merged?.views, 41)
  assert.equal(merged?.reach, 30)
  assert.equal(merged?.replies, 4)
  assert.equal(merged?.shares, 2)
  assert.equal(merged?.total_interactions, 11)
  assert.equal(merged?.navigation, 9)
  assert.equal(merged?.taps_forward, 7)
  assert.equal(merged?.taps_back, 1)
  assert.equal(merged?.exits, 2)
  assert.equal(merged?.swipe_forward, 1)
  assert.equal(merged?.follows, 3)
  assert.equal(merged?.profile_visits, 5)
  assert.equal(merged?.raw?.reach, 30)
  assert.equal(merged?.raw?.follows, 3)
})

test('syncActiveStoryInsights: preserves prior ok breakdown when the new capture has none', async () => {
  const inserted: InsightsSnapshotInsert[] = []
  const story = post({
    id: 'story-merge',
    account_id: 'acc-ig-1',
    media_type: 'story',
    published_media_id: 'ms',
    published_at: '2026-12-20T08:00:00.000Z',
  })
  const deps = storyCaptureDeps({
    stories: [story],
    loadLatestOkSnapshot: async () => ({
      views: 20,
      reach: 18,
      taps_forward: 4,
      taps_back: 1,
      exits: 2,
      swipe_forward: 1,
    }),
    fetchInsights: async () => ({
      media_id: 'ms',
      media_type: 'story',
      metrics: { views: 22, reach: 19, navigation: 8 },
    }),
    insertSnapshots: async (rows) => {
      inserted.push(...rows)
      return rows.length
    },
  })
  const summary = await syncActiveStoryInsights({
    maxDurationMs: 30_000,
    now: new Date('2026-12-20T12:00:00.000Z'),
    deps,
  })
  assert.equal(summary.synced, 1)
  assert.equal(inserted[0]?.views, 22)
  assert.equal(inserted[0]?.taps_forward, 4)
  assert.equal(inserted[0]?.exits, 2)
})

test('syncActiveStoryInsights: skips a new ok row that would wipe prior views/reach', async () => {
  const inserted: InsightsSnapshotInsert[] = []
  const story = post({
    id: 'story-wipe',
    account_id: 'acc-ig-1',
    media_type: 'story',
    published_media_id: 'ms',
    published_at: '2026-12-20T08:00:00.000Z',
  })
  const deps = storyCaptureDeps({
    stories: [story],
    loadLatestOkSnapshot: async () => ({
      views: 20,
      reach: 18,
      taps_forward: 4,
      taps_back: null,
      exits: null,
      swipe_forward: null,
    }),
    fetchInsights: async () => ({
      media_id: 'ms',
      media_type: 'story',
      metrics: { replies: 1 },
    }),
    insertSnapshots: async (rows) => {
      inserted.push(...rows)
      return rows.length
    },
  })
  const summary = await syncActiveStoryInsights({
    maxDurationMs: 30_000,
    now: new Date('2026-12-20T12:00:00.000Z'),
    deps,
  })
  assert.equal(summary.synced, 0)
  assert.equal(inserted.length, 0)
})

test('classifyStorySyncAction: missing or NaN published_at waits and never finalizes', () => {
  const base = {
    publishedMediaId: 'media-1',
    latestSnapshot: null as { captured_at: string } | null,
    finalizedAt: null as string | null,
    force: false,
    now: new Date('2026-12-21T12:00:00.000Z'),
  }
  assert.equal(classifyStorySyncAction({ ...base, publishedAt: null }), 'wait')
  assert.equal(classifyStorySyncAction({ ...base, publishedAt: null, force: true }), 'wait')
  assert.equal(classifyStorySyncAction({ ...base, publishedAt: 'not-a-date' }), 'wait')
  assert.equal(classifyStorySyncAction({ ...base, publishedAt: 'not-a-date', force: true }), 'wait')
})

test('syncActiveStoryInsights: skips Story fetch when remaining budget is under 8s', async () => {
  let fetches = 0
  const deps = storyCaptureDeps({
    stories: [
      post({
        id: 'story-budget',
        account_id: 'acc-ig-1',
        media_type: 'story',
        published_media_id: 'ms',
        published_at: '2026-12-20T08:00:00.000Z',
      }),
    ],
    fetchInsights: async () => {
      fetches++
      return { media_id: 'ms', media_type: 'story', metrics: { views: 3, reach: 2 } }
    },
  })
  const summary = await syncActiveStoryInsights({
    maxDurationMs: 7_000,
    now: new Date('2026-12-20T12:00:00.000Z'),
    deps,
  })
  assert.equal(STORY_FETCH_MIN_REMAINING_MS, 8_000)
  assert.equal(STORY_STOP_REMAINING_MS, 4_000)
  assert.equal(fetches, 0)
  assert.equal(summary.synced, 0)
  assert.equal(summary.partial, true)
})

test('syncActiveStoryInsights: 15s capture budget still fetches at least one Story', async () => {
  let fetches = 0
  const deps = storyCaptureDeps({
    stories: [
      post({
        id: 'story-tight',
        account_id: 'acc-ig-1',
        media_type: 'story',
        published_media_id: 'ms',
        published_at: '2026-12-20T08:00:00.000Z',
      }),
    ],
    fetchInsights: async () => {
      fetches++
      return { media_id: 'ms', media_type: 'story', metrics: { views: 3, reach: 2 } }
    },
  })
  const summary = await syncActiveStoryInsights({
    maxDurationMs: 15_000,
    now: new Date('2026-12-20T12:00:00.000Z'),
    deps,
  })
  assert.equal(fetches, 1)
  assert.equal(summary.synced, 1)
})

test('storyGraphRequestTimeoutMs caps Graph calls at 7s with a 1.5s margin', () => {
  const deadline = 100_000
  assert.equal(storyGraphRequestTimeoutMs(deadline, 80_000), 7_000)
  assert.equal(storyGraphRequestTimeoutMs(deadline, 95_000), 3_500)
  assert.equal(storyGraphRequestTimeoutMs(deadline, 90_000), 7_000)
  assert.equal(storyGraphRequestTimeoutMs(deadline, 100_000), 0)
  assert.equal(storyGraphRequestTimeoutMs(deadline, 101_000), 0)
})

test('dashboard Story navigation cell uses navigation only; MetricCell rejects non-finite values', () => {
  const src = readFileSync(
    join(process.cwd(), 'src/components/admin/rendimiento-dashboard.tsx'),
    'utf8',
  )
  assert.match(src, /if \(value == null \|\| !Number\.isFinite\(value\)\)/)
  assert.match(src, /<MetricCell value=\{p\.latest\?\.navigation\} \/>/)
  assert.doesNotMatch(src, /p\.latest\?\.navigation \?\? p\.latest\?\.exits/)
})

test('shouldFinalizeStoryAfterFetchFailure: grace window keeps transient errors retryable', () => {
  const graceAge = STORY_LIFETIME_MS + 10 * 60 * 1000
  const timeout = Object.assign(new Error('timeout'), { name: 'TimeoutError' })
  assert.equal(
    shouldFinalizeStoryAfterFetchFailure({
      ageMs: graceAge,
      error: timeout,
      errorCode: 'meta_error',
    }),
    false,
  )
  assert.equal(
    shouldFinalizeStoryAfterFetchFailure({
      ageMs: graceAge,
      error: new MetaApiError(4, 'limit'),
      errorCode: 'rate_limited',
    }),
    false,
  )
  assert.equal(
    shouldFinalizeStoryAfterFetchFailure({
      ageMs: graceAge,
      error: new MetaApiError(10, 'Not enough viewers for the media to show insights'),
      errorCode: 'story_insufficient_viewers',
    }),
    false,
  )
  assert.equal(
    shouldFinalizeStoryAfterFetchFailure({
      ageMs: graceAge,
      error: new MetaApiError(24, 'Media not found'),
      errorCode: 'media_not_found',
    }),
    true,
  )
  assert.equal(
    shouldFinalizeStoryAfterFetchFailure({
      ageMs: graceAge,
      error: new EmptyStoryInsightsError(),
      errorCode: 'meta_error',
    }),
    false,
  )
  assert.equal(isEmptyStoryInsightsError(new EmptyStoryInsightsError()), true)
  assert.equal(isEmptyStoryInsightsPayload({ media_id: 'm', media_type: 'story', metrics: {} }), true)
  assert.equal(
    shouldFinalizeStoryAfterFetchFailure({
      ageMs: STORY_FINALIZE_AFTER_MS,
      error: timeout,
      errorCode: 'meta_error',
    }),
    true,
  )
  assert.equal(
    shouldFinalizeStoryAfterFetchFailure({
      ageMs: STORY_FINALIZE_AFTER_MS,
      error: new EmptyStoryInsightsError(),
      errorCode: 'meta_error',
    }),
    true,
  )
})

test('syncActiveStoryInsights: grace-window timeout/rate_limit/meta_error leave the Story unfinalized', async () => {
  const story = post({
    id: 'story-grace-retry',
    account_id: 'acc-ig-1',
    media_type: 'story',
    published_media_id: 'ms',
    published_at: '2026-12-20T00:00:00.000Z',
  })
  const now = new Date('2026-12-21T00:10:00.000Z')
  const timeout = Object.assign(new Error('The operation was aborted due to timeout'), {
    name: 'TimeoutError',
  })

  for (const err of [
    timeout,
    new MetaApiError(4, 'Application request limit reached'),
    new MetaApiError(1, 'temporary graph error'),
    new MetaApiError(10, '(#10) Not enough viewers for the media to show insights'),
  ]) {
    const deps = storyCaptureDeps({
      stories: [story],
      fetchInsights: async () => {
        throw err
      },
    })
    const summary = await syncActiveStoryInsights({
      maxDurationMs: 30_000,
      now,
      deps,
    })
    const bag = deps as StoryCaptureDeps & { _finalized: string[] }
    assert.equal(summary.finalized, 0, String(err))
    assert.deepEqual(bag._finalized, [])
  }
})

test('syncActiveStoryInsights: grace-window media_not_found finalizes; empty payload stays retryable', async () => {
  const story = post({
    id: 'story-grace-gone',
    account_id: 'acc-ig-1',
    media_type: 'story',
    published_media_id: 'ms',
    published_at: '2026-12-20T00:00:00.000Z',
  })
  const now = new Date('2026-12-21T00:10:00.000Z')

  const gone = storyCaptureDeps({
    stories: [story],
    fetchInsights: async () => {
      throw new MetaApiError(24, '(#24) Media not found')
    },
  })
  const goneSummary = await syncActiveStoryInsights({ maxDurationMs: 30_000, now, deps: gone })
  const goneBag = gone as StoryCaptureDeps & { _finalized: string[] }
  assert.equal(goneSummary.finalized, 1)
  assert.deepEqual(goneBag._finalized, ['story-grace-gone'])

  const empty = storyCaptureDeps({
    stories: [{ ...story, id: 'story-grace-empty' }],
    fetchInsights: async () => ({ media_id: 'ms', media_type: 'story', metrics: {} }),
  })
  const emptySummary = await syncActiveStoryInsights({ maxDurationMs: 30_000, now, deps: empty })
  const emptyBag = empty as StoryCaptureDeps & { _finalized: string[] }
  assert.equal(emptySummary.finalized, 0)
  assert.deepEqual(emptyBag._finalized, [])
})

test('syncActiveStoryInsights: grace-window successful capture finalizes after the Meta fetch', async () => {
  let fetches = 0
  const deps = storyCaptureDeps({
    stories: [
      post({
        id: 'story-grace-ok',
        account_id: 'acc-ig-1',
        media_type: 'story',
        published_media_id: 'ms',
        published_at: '2026-12-20T00:00:00.000Z',
      }),
    ],
    fetchInsights: async () => {
      fetches++
      return { media_id: 'ms', media_type: 'story', metrics: { views: 9, reach: 8 } }
    },
  })
  const summary = await syncActiveStoryInsights({
    maxDurationMs: 30_000,
    now: new Date('2026-12-21T00:10:00.000Z'),
    deps,
  })
  const bag = deps as StoryCaptureDeps & { _finalized: string[] }
  assert.equal(fetches, 1)
  assert.equal(summary.synced, 1)
  assert.equal(summary.finalized, 1)
  assert.deepEqual(bag._finalized, ['story-grace-ok'])
})

test('syncActiveStoryInsights: loadLatestSnapshot error skips that Story instead of treating it as uncaptured', async () => {
  let fetches = 0
  const deps = storyCaptureDeps({
    stories: [
      post({
        id: 'story-latest-fail',
        account_id: 'acc-ig-1',
        media_type: 'story',
        published_media_id: 'ms',
        published_at: '2026-12-20T08:00:00.000Z',
      }),
    ],
    loadLatestSnapshot: async () => {
      throw new Error('Could not load latest story snapshot.')
    },
    fetchInsights: async () => {
      fetches++
      return { media_id: 'ms', media_type: 'story', metrics: { views: 3, reach: 2 } }
    },
  })
  const summary = await syncActiveStoryInsights({
    maxDurationMs: 30_000,
    now: new Date('2026-12-20T12:00:00.000Z'),
    deps,
  })
  assert.equal(fetches, 0)
  assert.equal(summary.synced, 0)
  assert.equal(summary.errors, 1)
})

test('loadLatestSnapshot default implementation throws on DB error', () => {
  const src = readFileSync(join(process.cwd(), 'src/lib/social/insights-sync.ts'), 'utf8')
  assert.match(src, /Could not load latest story snapshot/)
  assert.doesNotMatch(
    src,
    /latest story snapshot:', error\.message\)\n\s+return null/,
  )
})

test('social-publisher route measures Story capture from invocation start', () => {
  const src = readFileSync(
    join(process.cwd(), 'src/app/api/internal/social-publisher/route.ts'),
    'utf8',
  )
  assert.match(src, /const invocationStart = Date\.now\(\)/)
  assert.match(
    src,
    /invocationStart \+ PUBLISHER_MAX_DURATION_MS - PUBLISHER_STORY_RESPONSE_MARGIN_MS/,
  )
  assert.match(src, /storyCaptureDurationMs\(remainingFromInvocationMs\)/)
})

test('syncSocialPostInsights: daily Story finalization stamps only after insertSnapshots succeeds', async () => {
  const events: string[] = []
  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => [igAccount()],
    listPublishedPosts: async () => [
      post({
        id: 'story-finalize-after-insert',
        account_id: 'acc-ig-1',
        media_type: 'story',
        published_media_id: 'ms',
        published_at: '2026-12-20T00:00:00.000Z',
      }),
    ],
    listPostIdsWithSnapshots: async () => capturedPresence('story-finalize-after-insert'),
    insertSnapshots: async (rows) => {
      events.push('insert')
      return rows.length
    },
    hasOkSnapshot: async () => true,
    finalizeStoryMetrics: async (id) => {
      events.push(`finalize:${id}`)
    },
    decrypt: () => 'plain-token',
    fetchInsights: async () => ({
      media_id: 'ms',
      media_type: 'story',
      metrics: { views: 18, reach: 14 },
    }),
    now: () => new Date('2026-12-21T00:10:00.000Z'),
  }
  await syncSocialPostInsights(deps)
  assert.deepEqual(events, ['insert', 'finalize:story-finalize-after-insert'])
})

test('syncSocialPostInsights: insertSnapshots throw leaves story_metrics_finalized_at unstamped', async () => {
  const finalized: string[] = []
  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => [igAccount()],
    listPublishedPosts: async () => [
      post({
        id: 'story-insert-fail',
        account_id: 'acc-ig-1',
        media_type: 'story',
        published_media_id: 'ms',
        published_at: '2026-12-20T00:00:00.000Z',
      }),
    ],
    listPostIdsWithSnapshots: async () => capturedPresence('story-insert-fail'),
    insertSnapshots: async () => {
      throw new Error('Could not insert insight snapshots.')
    },
    hasOkSnapshot: async () => true,
    finalizeStoryMetrics: async (id) => {
      finalized.push(id)
    },
    decrypt: () => 'plain-token',
    fetchInsights: async () => ({
      media_id: 'ms',
      media_type: 'story',
      metrics: { views: 18, reach: 14 },
    }),
    now: () => new Date('2026-12-21T00:10:00.000Z'),
  }
  await syncSocialPostInsights(deps)
  assert.deepEqual(finalized, [])
})

test('syncSocialPostInsights: EmptyStoryInsightsError stays unfinalized during 24h–24h30m grace window', async () => {
  const inserted: InsightsSnapshotInsert[] = []
  const finalized: string[] = []
  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => [igAccount()],
    listPublishedPosts: async () => [
      post({
        id: 'story-grace-empty',
        account_id: 'acc-ig-1',
        media_type: 'story',
        published_media_id: 'ms',
        published_at: '2026-12-20T00:00:00.000Z',
      }),
    ],
    listPostIdsWithSnapshots: async () => emptyPresence(),
    insertSnapshots: async (rows) => {
      inserted.push(...rows)
      return rows.length
    },
    hasOkSnapshot: async () => false,
    finalizeStoryMetrics: async (id) => {
      finalized.push(id)
    },
    decrypt: () => 'plain-token',
    fetchInsights: async () => {
      throw new EmptyStoryInsightsError()
    },
    now: () => new Date('2026-12-21T00:15:00.000Z'),
  }
  await syncSocialPostInsights(deps)
  assert.equal(inserted[0]?.error_code, 'meta_error')
  assert.deepEqual(finalized, [])
})

test('retryInsightsSyncWhileBusy: waits through a brief Story capture lock then succeeds', async () => {
  let attempts = 0
  let clock = 0
  const sleeps: number[] = []
  const summary = await retryInsightsSyncWhileBusy(
    async () => {
      attempts++
      if (attempts < 3) throw new InsightsSyncInProgressError()
      return { accounts: [], inserted: 4 }
    },
    {
      budgetMs: 65_000,
      intervalMs: 5_000,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms)
        clock += ms
      },
    },
  )
  assert.equal(summary.inserted, 4)
  assert.equal(attempts, 3)
  assert.deepEqual(sleeps, [5_000, 5_000])
})

test('syncSocialPostInsights: daily Instagram sync processes Stories before feed posts', async () => {
  const order: string[] = []
  const now = new Date('2026-12-20T23:00:00.000Z')
  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => [igAccount()],
    listPublishedPosts: async () => [
      post({
        id: 'reel-before-story-in-list',
        account_id: 'acc-ig-1',
        media_type: 'reel',
        published_media_id: 'm-reel',
        published_at: '2026-12-20T10:00:00.000Z',
      }),
      post({
        id: 'story-near-expiry',
        account_id: 'acc-ig-1',
        media_type: 'story',
        published_media_id: 'm-story',
        published_at: '2026-12-20T00:15:00.000Z',
      }),
    ],
    listPostIdsWithSnapshots: async () => emptyPresence(),
    insertSnapshots: async (rows) => rows.length,
    hasOkSnapshot: async () => false,
    decrypt: () => 'plain-token',
    concurrency: 1,
    now: () => now,
    fetchInsights: async (_account, _token, p) => {
      order.push(p.media_type)
      if (p.media_type === 'story') {
        return { media_id: 'm-story', media_type: 'story', metrics: { views: 11, reach: 9 } }
      }
      return { media_id: 'm-reel', media_type: 'reel', metrics: { views: 20, likes: 2 } }
    },
  }
  const summary = await syncSocialPostInsights(deps)
  assert.deepEqual(order, ['story', 'reel'])
  assert.equal(summary.accounts[0]?.ok, 2)
})

test('syncSocialPostInsights: fatal feed error cannot prevent earlier Story capture', async () => {
  const order: string[] = []
  const now = new Date('2026-12-20T23:00:00.000Z')
  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => [igAccount()],
    listPublishedPosts: async () => [
      post({
        id: 'reel-fatal',
        account_id: 'acc-ig-1',
        media_type: 'reel',
        published_media_id: 'm-reel',
        published_at: '2026-12-20T10:00:00.000Z',
      }),
      post({
        id: 'story-before-fatal-feed',
        account_id: 'acc-ig-1',
        media_type: 'story',
        published_media_id: 'm-story',
        published_at: '2026-12-20T00:15:00.000Z',
      }),
    ],
    listPostIdsWithSnapshots: async () => emptyPresence(),
    insertSnapshots: async (rows) => rows.length,
    hasOkSnapshot: async () => false,
    decrypt: () => 'plain-token',
    concurrency: 1,
    now: () => now,
    fetchInsights: async (_account, _token, p) => {
      order.push(p.media_type)
      if (p.media_type === 'story') {
        return { media_id: 'm-story', media_type: 'story', metrics: { views: 7, reach: 6 } }
      }
      throw new MetaApiError(190, 'Error validating access token: Session has expired')
    },
  }
  const summary = await syncSocialPostInsights(deps)
  assert.deepEqual(order, ['story', 'reel'])
  assert.equal(summary.accounts[0]?.ok, 1)
  assert.equal(summary.accounts[0]?.error_code, 'token_expired')
})

test('insightsSyncBudgetForInvocation: remaining invocation time shrinks the Meta budget', () => {
  const now = 1_000_000
  assert.equal(insightsSyncBudgetForInvocation(undefined, now), 240_000)
  assert.equal(insightsSyncBudgetForInvocation(now + 275_000, now), 240_000)
  assert.equal(insightsSyncBudgetForInvocation(now + 40_000, now), 30_000)
  assert.equal(insightsSyncBudgetForInvocation(now + 20_000, now), 15_000)
})

test('retryInsightsSyncWhileBusy: stops retrying when invocation deadline remaining is under 30s', async () => {
  let attempts = 0
  let receivedDeadline: number | undefined
  let clock = 0
  const invocationDeadline = 50_000
  await assert.rejects(
    () =>
      retryInsightsSyncWhileBusy(
        async (syncOpts) => {
          attempts++
          receivedDeadline = syncOpts?.deadlineMs
          throw new InsightsSyncInProgressError()
        },
        {
          budgetMs: 65_000,
          intervalMs: 5_000,
          deadlineMs: invocationDeadline,
          now: () => clock,
          sleep: async (ms) => {
            clock += ms
          },
        },
      ),
    InsightsSyncInProgressError,
  )
  assert.equal(receivedDeadline, invocationDeadline)
  // Attempts at t=0..25s; at t=25s remaining before the 50s deadline is 25s (< 30s).
  assert.equal(attempts, 6)
  assert.equal(clock, 25_000)
})

test('retryInsightsSyncWhileBusy + runInsightsSync share the invocation deadline after lock wait', async () => {
  let clock = 0
  const invocationDeadline = 80_000
  const budgets: number[] = []
  const summary = await retryInsightsSyncWhileBusy(
    async (syncOpts) => {
      if (clock < 10_000) throw new InsightsSyncInProgressError()
      const deadlineMs = syncOpts?.deadlineMs ?? syncOpts?.maxDurationMs
      budgets.push(insightsSyncBudgetForInvocation(deadlineMs, clock))
      return { accounts: [], inserted: 2 }
    },
    {
      budgetMs: 65_000,
      intervalMs: 5_000,
      deadlineMs: invocationDeadline,
      maxDurationMs: invocationDeadline,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms
      },
    },
  )
  assert.equal(summary.inserted, 2)
  assert.equal(clock, 10_000)
  assert.deepEqual(budgets, [60_000])
})

test('social-insights-sync route retries a busy lock before returning 409', () => {
  const src = readFileSync(
    join(process.cwd(), 'src/app/api/internal/social-insights-sync/route.ts'),
    'utf8',
  )
  assert.match(src, /invocationDeadline = Date\.now\(\) \+ 275_000/)
  assert.match(src, /retryInsightsSyncWhileBusy\(runInsightsSync, \{\s*deadlineMs: invocationDeadline,/)
  const syncSrc = readFileSync(join(process.cwd(), 'src/lib/social/insights-sync.ts'), 'utf8')
  assert.match(syncSrc, /insightsSyncBudgetForInvocation\(invocationDeadline\)/)
  assert.match(
    syncSrc,
    /Math\.min\(\s*INSIGHTS_SYNC_TIME_BUDGET_MS,\s*Math\.max\(INSIGHTS_SYNC_MIN_BUDGET_MS, invocationDeadlineMs - nowMs - INSIGHTS_SYNC_WRAP_UP_MS\)/,
  )
})

const priorOkStoryMetrics = {
  views: 42,
  reach: 31,
  shares: 2,
  total_interactions: 11,
  replies: 4,
  navigation: 9,
  taps_forward: 7,
  taps_back: 1,
  exits: 2,
  swipe_forward: 1,
  follows: 3,
  profile_visits: 5,
  raw: { views: 42, reach: 31, replies: 4 },
}

test('syncSocialPostInsights: finalize copies prior ok Story snapshot when latest is error', async () => {
  const inserted: InsightsSnapshotInsert[] = []
  const finalized: string[] = []
  let metaCalls = 0
  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => [igAccount()],
    listPublishedPosts: async () => [
      post({
        id: 'story-shadowed',
        account_id: 'acc-ig-1',
        media_type: 'story',
        published_media_id: 'ms',
        published_at: '2026-12-20T00:00:00.000Z',
      }),
    ],
    listPostIdsWithSnapshots: async () => capturedPresence('story-shadowed'),
    insertSnapshots: async (rows) => {
      inserted.push(...rows)
      return rows.length
    },
    hasOkSnapshot: async () => true,
    loadLatestSnapshot: async () => ({ captured_at: '2026-12-21T00:00:00.000Z', status: 'error' }),
    loadLatestOkSnapshot: async () => priorOkStoryMetrics,
    finalizeStoryMetrics: async (id) => {
      finalized.push(id)
    },
    decrypt: () => 'plain-token',
    fetchInsights: async () => {
      metaCalls++
      throw new Error('expired Story repair must not call Meta')
    },
    now: () => new Date('2026-12-21T00:30:00.000Z'),
  }
  await syncSocialPostInsights(deps)
  assert.equal(metaCalls, 0)
  assert.equal(inserted.length, 1)
  assert.equal(inserted[0]?.status, 'ok')
  assert.equal(inserted[0]?.post_id, 'story-shadowed')
  assert.equal(inserted[0]?.views, 42)
  assert.equal(inserted[0]?.reach, 31)
  assert.equal(inserted[0]?.shares, 2)
  assert.equal(inserted[0]?.total_interactions, 11)
  assert.equal(inserted[0]?.replies, 4)
  assert.equal(inserted[0]?.navigation, 9)
  assert.equal(inserted[0]?.taps_forward, 7)
  assert.equal(inserted[0]?.taps_back, 1)
  assert.equal(inserted[0]?.exits, 2)
  assert.equal(inserted[0]?.swipe_forward, 1)
  assert.equal(inserted[0]?.follows, 3)
  assert.equal(inserted[0]?.profile_visits, 5)
  assert.deepEqual(inserted[0]?.raw, priorOkStoryMetrics.raw)
  assert.deepEqual(finalized, ['story-shadowed'])
})

test('syncSocialPostInsights: finalize does not copy when latest Story snapshot is already ok', async () => {
  const inserted: InsightsSnapshotInsert[] = []
  const finalized: string[] = []
  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => [igAccount()],
    listPublishedPosts: async () => [
      post({
        id: 'story-latest-ok',
        account_id: 'acc-ig-1',
        media_type: 'story',
        published_media_id: 'ms',
        published_at: '2026-12-20T00:00:00.000Z',
      }),
    ],
    listPostIdsWithSnapshots: async () => capturedPresence('story-latest-ok'),
    insertSnapshots: async (rows) => {
      inserted.push(...rows)
      return rows.length
    },
    hasOkSnapshot: async () => true,
    loadLatestSnapshot: async () => ({ captured_at: '2026-12-20T20:00:00.000Z', status: 'ok' }),
    loadLatestOkSnapshot: async () => priorOkStoryMetrics,
    finalizeStoryMetrics: async (id) => {
      finalized.push(id)
    },
    decrypt: () => 'plain-token',
    fetchInsights: async () => {
      throw new Error('stories past 24h30m must not call Meta')
    },
    now: () => new Date('2026-12-21T00:30:00.000Z'),
  }
  await syncSocialPostInsights(deps)
  assert.equal(inserted.length, 0)
  assert.deepEqual(finalized, ['story-latest-ok'])
})

test('syncSocialPostInsights: copy insert failure leaves Story unfinalized', async () => {
  const finalized: string[] = []
  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => [igAccount()],
    listPublishedPosts: async () => [
      post({
        id: 'story-copy-fail',
        account_id: 'acc-ig-1',
        media_type: 'story',
        published_media_id: 'ms',
        published_at: '2026-12-20T00:00:00.000Z',
      }),
    ],
    listPostIdsWithSnapshots: async () => capturedPresence('story-copy-fail'),
    insertSnapshots: async () => {
      throw new Error('Could not insert insight snapshots.')
    },
    hasOkSnapshot: async () => true,
    loadLatestSnapshot: async () => ({ captured_at: '2026-12-21T00:00:00.000Z', status: 'skipped' }),
    loadLatestOkSnapshot: async () => priorOkStoryMetrics,
    finalizeStoryMetrics: async (id) => {
      finalized.push(id)
    },
    decrypt: () => 'plain-token',
    fetchInsights: async () => {
      throw new Error('expired Story repair must not call Meta')
    },
    now: () => new Date('2026-12-21T00:30:00.000Z'),
  }
  await syncSocialPostInsights(deps)
  assert.deepEqual(finalized, [])
})

test('syncActiveStoryInsights: expire copies prior ok Story snapshot when latest is error', async () => {
  const inserted: InsightsSnapshotInsert[] = []
  const story = post({
    id: 'story-capture-shadowed',
    account_id: 'acc-ig-1',
    media_type: 'story',
    published_media_id: 'ms',
    published_at: '2026-12-19T00:00:00.000Z',
  })
  let metaCalls = 0
  const deps = storyCaptureDeps({
    stories: [story],
    hasOkSnapshot: async () => true,
    loadLatestSnapshot: async () => ({ captured_at: '2026-12-20T00:00:00.000Z', status: 'error' }),
    loadLatestOkSnapshot: async () => priorOkStoryMetrics,
    fetchInsights: async () => {
      metaCalls++
      throw new Error('expired Story repair must not call Meta')
    },
    insertSnapshots: async (rows) => {
      inserted.push(...rows)
      return rows.length
    },
  })
  const summary = await syncActiveStoryInsights({
    maxDurationMs: 30_000,
    now: new Date('2026-12-20T01:00:00.000Z'),
    deps,
  })
  const bag = deps as StoryCaptureDeps & { _finalized: string[] }
  assert.equal(metaCalls, 0)
  assert.equal(summary.finalized, 1)
  assert.equal(inserted.length, 1)
  assert.equal(inserted[0]?.status, 'ok')
  assert.equal(inserted[0]?.views, 42)
  assert.equal(inserted[0]?.reach, 31)
  assert.deepEqual(bag._finalized, ['story-capture-shadowed'])
})

function insightSnap(
  over: Partial<InsightSnapshot> & Pick<InsightSnapshot, 'id' | 'post_id' | 'status'>,
): InsightSnapshot {
  return {
    account_id: 'acc-ig-1',
    captured_at: '2026-12-20T12:00:00.000Z',
    error_code: null,
    error_message: null,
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
    ...over,
  }
}

test('Rendimiento Story fallback picks latest ok row when latest view is error', () => {
  const latestByPost = new Map<string, InsightSnapshot>([
    [
      'story-1',
      insightSnap({
        id: 'err-1',
        post_id: 'story-1',
        status: 'error',
        error_code: 'meta_error',
        captured_at: '2026-12-21T00:00:00.000Z',
      }),
    ],
    [
      'reel-1',
      insightSnap({
        id: 'reel-err',
        post_id: 'reel-1',
        status: 'error',
        error_code: 'meta_error',
        views: null,
      }),
    ],
  ])
  const posts = [
    { id: 'story-1', media_type: 'story' },
    { id: 'reel-1', media_type: 'reel' },
  ]
  const storyIds = storyIdsNeedingLatestOkFallback(posts, latestByPost)
  assert.deepEqual(storyIds, ['story-1'])

  const fallback = pickLatestOkSnapshotPerPost([
    insightSnap({
      id: 'ok-new',
      post_id: 'story-1',
      status: 'ok',
      views: 42,
      reach: 31,
      captured_at: '2026-12-20T20:00:00.000Z',
    }),
    insightSnap({
      id: 'ok-old',
      post_id: 'story-1',
      status: 'ok',
      views: 10,
      reach: 8,
      captured_at: '2026-12-20T10:00:00.000Z',
    }),
  ])
  applyStoryLatestOkFallback(latestByPost, fallback, storyIds)
  assert.equal(latestByPost.get('story-1')?.id, 'ok-new')
  assert.equal(latestByPost.get('story-1')?.views, 42)
  assert.equal(latestByPost.get('story-1')?.status, 'ok')
})

test('Rendimiento Story fallback leaves non-Story latest rows unchanged', () => {
  const reelLatest = insightSnap({
    id: 'reel-err',
    post_id: 'reel-1',
    status: 'error',
    error_code: 'meta_error',
  })
  const imageLatest = insightSnap({
    id: 'img-ok',
    post_id: 'img-1',
    status: 'ok',
    views: 9,
  })
  const latestByPost = new Map<string, InsightSnapshot>([
    ['reel-1', reelLatest],
    ['img-1', imageLatest],
  ])
  const storyIds = storyIdsNeedingLatestOkFallback(
    [
      { id: 'reel-1', media_type: 'reel' },
      { id: 'img-1', media_type: 'image' },
    ],
    latestByPost,
  )
  assert.deepEqual(storyIds, [])
  applyStoryLatestOkFallback(
    latestByPost,
    new Map([
      [
        'reel-1',
        insightSnap({ id: 'reel-ok', post_id: 'reel-1', status: 'ok', views: 99 }),
      ],
    ]),
    storyIds,
  )
  assert.equal(latestByPost.get('reel-1'), reelLatest)
  assert.equal(latestByPost.get('img-1'), imageLatest)
})

test('storyIdsNeedingBaseTableOkLookup: Stories missing latest ok are rechecked on the base table', () => {
  const ids = storyIdsNeedingBaseTableOkLookup(
    ['story-ok', 'story-shadowed', 'reel-err'],
    new Set(['story-ok', 'story-shadowed']),
    new Set(['story-ok']),
  )
  assert.deepEqual(ids, ['story-shadowed'])
})

test('lookupStoryIdsWithOkSnapshot: bounded per-Story base-table ok checks', async () => {
  assert.equal(STORY_OK_LOOKUP_CONCURRENCY, 8)
  const calls: string[] = []
  let inflight = 0
  let maxInflight = 0
  const ids = Array.from({ length: 10 }, (_, i) => `story-${i}`)
  const found = await lookupStoryIdsWithOkSnapshot(ids, async (id) => {
    calls.push(id)
    inflight++
    maxInflight = Math.max(maxInflight, inflight)
    await Promise.resolve()
    inflight--
    return id === 'story-1' || id === 'story-9'
  })
  assert.equal(calls.length, 10)
  assert.equal(maxInflight, STORY_OK_LOOKUP_CONCURRENCY)
  assert.deepEqual([...found].sort(), ['story-1', 'story-9'])
})

test('resolveHasOkSnapshot: hasOkSnapshot wins over empty latest-only presence.ok', async () => {
  const presence: SnapshotPresence = {
    captured: new Set(['story-shadowed']),
    terminal: new Set(),
    ok: new Set(),
  }
  const deps = {
    hasOkSnapshot: async () => true,
  } as unknown as InsightsSyncDeps
  assert.equal(await resolveHasOkSnapshot('story-shadowed', deps, presence), true)

  const latestOnly = {
    hasOkSnapshot: undefined,
  } as unknown as InsightsSyncDeps
  assert.equal(await resolveHasOkSnapshot('story-shadowed', latestOnly, presence), false)
})

test('default Story ok lookups query the base table, not latest-view status', () => {
  const src = readFileSync(join(process.cwd(), 'src/lib/social/insights-sync.ts'), 'utf8')
  assert.match(src, /async hasOkSnapshot\(postId\) \{\s*const \{ data, error \} = await supabaseAdmin\(\)\s*\.from\('gaveho_social_post_insights'\)\s*\.select\('id'\)\s*\.eq\('post_id', postId\)\s*\.eq\('status', 'ok'\)\s*\.limit\(1\)/)
  assert.match(src, /storyIdsNeedingBaseTableOkLookup\(postIds, storyIds, ok\)/)
  assert.match(src, /lookupStoryIdsWithOkSnapshot\(storyLookupIds, hasOk\)/)
  assert.match(src, /\.from\('gaveho_social_post_insights'\)\s*\.select\('id'\)\s*\.eq\('post_id', postId\)\s*\.eq\('status', 'ok'\)\s*\.limit\(1\)/)
  assert.match(src, /hasOkSnapshot must query the base table for any status='ok' row/)
})

test('loadStoryOkFallbacks: one newest ok row per Story, batches of 8', async () => {
  assert.equal(RENDIMIENTO_STORY_OK_FALLBACK_BATCH, 8)
  const calls: string[] = []
  let inflight = 0
  let maxInflight = 0
  const ids = Array.from({ length: 10 }, (_, i) => `story-${i}`)
  const fallback = await loadStoryOkFallbacks(ids, async (id) => {
    calls.push(id)
    inflight++
    maxInflight = Math.max(maxInflight, inflight)
    await Promise.resolve()
    inflight--
    if (id === 'story-3') return null
    return insightSnap({
      id: `ok-${id}`,
      post_id: id,
      status: 'ok',
      views: 11,
    })
  })
  assert.equal(calls.length, 10)
  assert.equal(maxInflight, RENDIMIENTO_STORY_OK_FALLBACK_BATCH)
  assert.equal(fallback.size, 9)
  assert.equal(fallback.get('story-0')?.id, 'ok-story-0')
  assert.equal(fallback.has('story-3'), false)
})

test('Rendimiento Story ok fallback is bounded to one row per Story', () => {
  const src = readFileSync(join(process.cwd(), 'src/lib/social/rendimiento-data.ts'), 'utf8')
  assert.match(src, /export const RENDIMIENTO_STORY_OK_FALLBACK_BATCH = 8/)
  assert.match(src, /\.eq\('post_id', postId\)/)
  assert.match(src, /\.eq\('status', 'ok'\)/)
  assert.match(src, /\.limit\(1\)/)
  assert.match(src, /await loadStoryOkFallbacks\(storyFallbackIds\)/)
  assert.doesNotMatch(
    src,
    /\.in\('post_id', chunk\)\s*\.eq\('status', 'ok'\)\s*\.order\('captured_at'/,
  )
})

test('syncSocialPostInsights: prior ok Story is not treated as missing when latest-only presence.ok is empty', async () => {
  const inserted: InsightsSnapshotInsert[] = []
  const deps: InsightsSyncDeps = {
    listActiveAccounts: async () => [igAccount()],
    listPublishedPosts: async () => [
      post({
        id: 'story-shadowed-presence',
        account_id: 'acc-ig-1',
        media_type: 'story',
        published_media_id: 'ms',
        published_at: '2026-12-20T00:00:00.000Z',
      }),
    ],
    listPostIdsWithSnapshots: async () => ({
      captured: new Set(['story-shadowed-presence']),
      terminal: new Set(),
      ok: new Set(),
    }),
    insertSnapshots: async (rows) => {
      inserted.push(...rows)
      return rows.length
    },
    hasOkSnapshot: async () => true,
    decrypt: () => 'plain-token',
    fetchInsights: async () => {
      throw new MetaApiError(1, 'temporary graph error')
    },
    now: () => new Date('2026-12-20T02:00:00.000Z'),
  }
  await syncSocialPostInsights(deps)
  assert.equal(inserted.length, 0)
})
