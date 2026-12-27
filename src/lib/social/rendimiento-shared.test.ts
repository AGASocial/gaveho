import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  aggregateByProducer,
  aggregateStoryWorkingGroups,
  aggregateWorkingGroups,
  buildFeedRendimientoAggregates,
  buildStoryRendimientoStats,
  chicagoDateKey,
  compareNullableNumber,
  emptyStoryRendimientoStats,
  engagementRateFromLatest,
  formatChicago,
  isRendimientoPostId,
  mergePostContentFields,
  SIN_DATO_BUCKET,
  SIN_ETIQUETA_PRODUCER,
  storyCaptureState,
  storyRateFromLatest,
  storyStatusLabel,
  type InsightSnapshot,
  type RendimientoPost,
} from './rendimiento-shared'

function snap(partial: Partial<InsightSnapshot> & { views?: number | null }): InsightSnapshot {
  return {
    id: 's1',
    post_id: 'p1',
    account_id: 'a1',
    captured_at: '2026-01-01T00:00:00Z',
    status: 'ok',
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
    ...partial,
  }
}

test('chicagoDateKey returns YYYY-MM-DD in America/Chicago', () => {
  // 2026-01-15T06:00:00Z is still 2026-01-15 in Chicago (CST, UTC-6)
  assert.equal(chicagoDateKey('2026-01-15T06:00:00.000Z'), '2026-01-15')
  // Just after midnight UTC on Jan 16 is still Jan 15 in Chicago
  assert.equal(chicagoDateKey('2026-01-16T05:30:00.000Z'), '2026-01-15')
  assert.equal(chicagoDateKey(null), null)
})

test('compareNullableNumber: nulls always last in both directions', () => {
  assert.equal(compareNullableNumber(null, 0, 1) > 0, true)
  assert.equal(compareNullableNumber(null, 0, -1) > 0, true)
  assert.equal(compareNullableNumber(0, null, 1) < 0, true)
  assert.equal(compareNullableNumber(0, null, -1) < 0, true)
  assert.equal(compareNullableNumber(1, 2, 1) < 0, true)
  assert.equal(compareNullableNumber(1, 2, -1) > 0, true)
  assert.equal(compareNullableNumber(null, null, 1), 0)
})

test('formatChicago does not throw on invalid input', () => {
  assert.equal(formatChicago(null), '—')
  assert.ok(typeof formatChicago('2026-01-15T18:00:00.000Z') === 'string')
})

test('isRendimientoPostId accepts UUID v4-ish and rejects junk', () => {
  assert.equal(isRendimientoPostId('550e8400-e29b-41d4-a716-446655440000'), true)
  assert.equal(isRendimientoPostId('not-a-uuid'), false)
  assert.equal(isRendimientoPostId(''), false)
})

test('mergePostContentFields: metadata wins over content_log', () => {
  const merged = mergePostContentFields(
    { topic: 'from-meta', category: 'ia', hook: 'hook-meta', notes: 'n-meta', producer: 'claude' },
    { topic: 'from-log', category: 'cine', summary: 'sum-log', notes: 'n-log', blog_url: 'https://example.com' },
  )
  assert.equal(merged.topic, 'from-meta')
  assert.equal(merged.category, 'ia')
  assert.equal(merged.summary, 'hook-meta')
  assert.equal(merged.notes, 'n-meta')
  assert.equal(merged.blog_url, 'https://example.com')
  assert.equal(merged.producer, 'claude')
})

test('mergePostContentFields: falls back to content_log when metadata missing fields', () => {
  const merged = mergePostContentFields({}, { topic: 'log-topic', category: 'dev', summary: 'idea' })
  assert.equal(merged.topic, 'log-topic')
  assert.equal(merged.category, 'dev')
  assert.equal(merged.summary, 'idea')
})

test('engagementRateFromLatest: requires views>0 and all four interaction fields', () => {
  assert.equal(engagementRateFromLatest(null), null)
  assert.equal(engagementRateFromLatest(snap({ views: 0, likes: 10, comments: 0, saved: 0, shares: 0 })), null)
  assert.equal(engagementRateFromLatest(snap({ views: 100, likes: 10, comments: 5, saved: 3, shares: 2 })), 0.2)
  assert.equal(engagementRateFromLatest(snap({ views: 100 })), null)
  // Partial Meta payload: do not treat missing fields as 0
  assert.equal(engagementRateFromLatest(snap({ views: 100, likes: 10 })), null)
  assert.equal(engagementRateFromLatest(snap({ views: 100, likes: 10, comments: 1, saved: 1, shares: null })), null)
})

test('aggregateWorkingGroups: style/producer/tags, null averages, sin dato, empty', () => {
  assert.deepEqual(aggregateWorkingGroups([], 'style'), [])

  const posts = [
    {
      style: 'clay-3d',
      producer: 'claude',
      category: 'cine',
      series: 'paquete-diario',
      tags: ['a', 'b'],
      latest: snap({ views: 100, likes: 10, comments: 0, saved: 0, shares: 0 }),
    },
    {
      style: 'clay-3d',
      producer: null,
      category: 'cine',
      series: null,
      tags: ['a'],
      latest: snap({ views: 200, likes: null, comments: null, saved: null, shares: null }),
    },
    {
      style: null,
      producer: 'human',
      category: null,
      series: 'x',
      tags: [],
      latest: snap({ views: 50, likes: 5, comments: 0, saved: 0, shares: 0 }),
    },
  ]

  const byStyle = aggregateWorkingGroups(posts, 'style')
  assert.ok(byStyle.some((r) => r.key === 'clay-3d' && r.count === 2))
  assert.ok(byStyle.some((r) => r.key === SIN_DATO_BUCKET && r.count === 1))
  const clay = byStyle.find((r) => r.key === 'clay-3d')!
  // avg views: (100+200)/2 = 150; likes avg ignores null → 10 only
  assert.equal(clay.avg_views, 150)
  assert.equal(clay.avg_likes, 10)

  const byProducer = aggregateWorkingGroups(posts, 'producer')
  assert.ok(byProducer.some((r) => r.key === SIN_DATO_BUCKET))

  const byTag = aggregateWorkingGroups(posts, 'tag')
  const tagA = byTag.find((r) => r.key === 'a')!
  assert.equal(tagA.count, 2)
  const sinTag = byTag.find((r) => r.key === SIN_DATO_BUCKET)!
  assert.equal(sinTag.count, 1)

  // Sorted by avg views desc
  assert.ok((byStyle[0].avg_views ?? -1) >= (byStyle[byStyle.length - 1].avg_views ?? -1))
})

test('aggregateWorkingGroups ignores non-ok latest snapshots', () => {
  const rows = aggregateWorkingGroups(
    [
      {
        style: 'toon',
        producer: null,
        category: null,
        series: null,
        tags: [],
        latest: snap({ status: 'error', views: 999, likes: 1 }),
      },
    ],
    'style',
  )
  assert.equal(rows.length, 0)
})

function storyPost(over: Partial<RendimientoPost> = {}): RendimientoPost {
  return {
    id: 'story-1',
    account_id: 'a1',
    account_username: 'gaveho',
    account_label: 'GAVEHO',
    platform: 'instagram',
    media_type: 'story',
    media_urls: ['https://cdn.example/s.jpg'],
    cover_url: null,
    thumbnail_url: null,
    caption: '',
    published_at: '2026-12-20T12:00:00.000Z',
    published_permalink: null,
    published_media_id: 'media-story',
    story_metrics_finalized_at: null,
    category: null,
    topic: null,
    summary: null,
    notes: null,
    blog_url: null,
    producer: null,
    style: null,
    series: null,
    duration_sec: null,
    tags: [],
    metadata: null,
    agent_key_id: null,
    agent_key_name: null,
    generation_context: null,
    latest: snap({ status: 'ok', views: 20, replies: 1 }),
    history: [],
    ...over,
  }
}

test('storyCaptureState / storyStatusLabel: active, finalized, expired, no media id', () => {
  const now = new Date('2026-12-20T18:00:00.000Z')
  assert.equal(storyCaptureState(storyPost({ media_type: 'reel' }), now), null)
  assert.equal(storyCaptureState(storyPost({ published_media_id: null }), now), 'no_media_id')
  assert.equal(storyStatusLabel(storyPost({ published_media_id: null }), now), 'Sin ID de medio')

  assert.equal(storyCaptureState(storyPost(), now), 'active')
  assert.equal(storyStatusLabel(storyPost(), now), 'Activa · captura antes de 24h')

  const insufficient = storyPost({
    latest: snap({
      status: 'skipped',
      error_code: 'story_insufficient_viewers',
      views: null,
    }),
  })
  assert.equal(storyCaptureState(insufficient, now), 'active')
  assert.equal(storyStatusLabel(insufficient, now), '< 5 vistas')

  const finalized = storyPost({
    published_at: '2026-12-19T12:00:00.000Z',
    story_metrics_finalized_at: '2026-12-20T12:05:00.000Z',
    latest: snap({ status: 'ok', views: 80 }),
  })
  assert.equal(storyCaptureState(finalized, now), 'finalized')
  assert.equal(storyStatusLabel(finalized, now), 'Guardada · 24h')

  const expired = storyPost({
    published_at: '2026-12-19T12:00:00.000Z',
    story_metrics_finalized_at: '2026-12-20T12:05:00.000Z',
    latest: snap({ status: 'skipped', error_code: 'story_expired', views: null }),
  })
  assert.equal(storyCaptureState(expired, now), 'expired_no_data')
  assert.equal(storyStatusLabel(expired, now), 'Expiró sin datos')

  const graceUnfinalized = storyPost({
    published_at: '2026-12-19T17:45:00.000Z',
    story_metrics_finalized_at: null,
    latest: snap({ status: 'skipped', error_code: 'story_expired', views: null }),
  })
  // 24h15m after publish, still unfinalized → active (grace window through 24h30m).
  assert.equal(storyCaptureState(graceUnfinalized, now), 'active')
})

function feedPost(over: Partial<RendimientoPost> = {}): RendimientoPost {
  return storyPost({
    id: 'reel-1',
    media_type: 'reel',
    published_permalink: 'https://www.instagram.com/reel/ABC',
    latest: snap({
      status: 'ok',
      views: 1000,
      reach: 800,
      likes: 50,
      comments: 4,
      saved: 3,
      shares: 2,
      total_interactions: 59,
    }),
    ...over,
  })
}

test('buildFeedRendimientoAggregates: Stories never enter byCategory, byAccount, top5, or byWorking', () => {
  const posts = [
    feedPost({
      id: 'reel-low',
      category: 'cine',
      style: 'toon',
      account_username: 'gaveho',
      latest: snap({ views: 100, reach: 80, likes: 10, comments: 1, saved: 1, shares: 0, total_interactions: 12 }),
    }),
    feedPost({
      id: 'tiktok-1',
      platform: 'tiktok',
      media_type: 'reel',
      category: 'cine',
      style: 'toon',
      account_username: 'gaveho.tt',
      latest: snap({ views: 40, reach: 30, likes: 2, comments: 0, saved: 0, shares: 0, total_interactions: 2 }),
    }),
    storyPost({
      id: 'story-hot',
      category: 'cine',
      style: 'toon',
      account_username: 'gaveho',
      latest: snap({
        views: 99999,
        reach: 88888,
        replies: 400,
        shares: 50,
        navigation: 20,
        exits: 10,
        likes: 1,
        comments: 1,
        saved: 1,
      }),
    }),
  ]

  const feed = buildFeedRendimientoAggregates(posts)
  const cine = feed.byCategory.find((r) => r.key === 'cine')!
  assert.equal(cine.count, 2)
  assert.equal(cine.views, 70) // (100+40)/2 rounded; Story 99999 excluded
  assert.equal(feed.byAccount.some((r) => r.count === 1 && r.views === 99999), false)
  assert.deepEqual(
    feed.top5.map((r) => r.id),
    ['reel-low', 'tiktok-1'],
  )
  assert.equal(feed.top5.some((r) => r.id === 'story-hot'), false)
  const toon = feed.byWorking.find((r) => r.key === 'toon')!
  assert.equal(toon.count, 2)
  assert.equal(toon.avg_views, 70)

  const workingOnlyStories = aggregateWorkingGroups(
    posts.filter((p) => p.media_type === 'story'),
    'style',
  )
  assert.equal(workingOnlyStories.length, 0)
})

test('aggregateByProducer: Reels/posts only, sin etiqueta, median/avg/watch/totals; Stories excluded', () => {
  const rows = aggregateByProducer([
    feedPost({
      id: 'g1',
      producer: 'gaveho',
      latest: snap({ views: 100, likes: 10, saved: 2, shares: 1, avg_watch_time_ms: 4000 }),
    }),
    feedPost({
      id: 'g2',
      producer: 'gaveho',
      latest: snap({ views: 300, likes: 20, saved: 4, shares: 3, avg_watch_time_ms: 6000 }),
    }),
    feedPost({
      id: 'c1',
      producer: 'claude-reels',
      latest: snap({ views: 50, likes: 1, saved: 0, shares: 0, avg_watch_time_ms: 2000 }),
    }),
    feedPost({
      id: 'u1',
      producer: null,
      latest: snap({ views: 10, likes: 1, saved: 1, shares: 1, avg_watch_time_ms: null }),
    }),
    storyPost({
      id: 'story-hot',
      producer: 'gaveho',
      latest: snap({ views: 99999, likes: 9, saved: 9, shares: 9, avg_watch_time_ms: 9000 }),
    }),
    feedPost({
      id: 'err',
      producer: 'gaveho',
      latest: snap({ status: 'error', views: 1, likes: 1, saved: 1, shares: 1 }),
    }),
  ])

  assert.equal(rows.some((r) => r.count === 1 && r.median_views === 99999), false)
  const gaveho = rows.find((r) => r.producer === 'gaveho')!
  assert.equal(gaveho.count, 2)
  assert.equal(gaveho.median_views, 200)
  assert.equal(gaveho.avg_views, 200)
  assert.equal(gaveho.avg_watch_time_ms, 5000)
  assert.equal(gaveho.total_likes, 30)
  assert.equal(gaveho.total_saved, 6)
  assert.equal(gaveho.total_shares, 4)

  const unlabeled = rows.find((r) => r.producer === SIN_ETIQUETA_PRODUCER)!
  assert.equal(unlabeled.count, 1)
  assert.equal(unlabeled.avg_watch_time_ms, null)

  const storiesOnly = aggregateByProducer([storyPost({ producer: 'gaveho' })])
  assert.equal(storiesOnly.length, 0)
})

test('buildStoryRendimientoStats: empty lookback is backward-compatible empty block', () => {
  assert.deepEqual(buildStoryRendimientoStats([]), emptyStoryRendimientoStats())
  assert.deepEqual(buildStoryRendimientoStats([feedPost()]), emptyStoryRendimientoStats())
})

test('buildStoryRendimientoStats: only Stories, grouping, nulls, top5 order, rates', () => {
  const posts = [
    feedPost({
      id: 'reel-should-not-count',
      category: 'ia',
      style: 'clay-3d',
      latest: snap({ views: 5000, reach: 4000, likes: 10, comments: 0, saved: 0, shares: 0 }),
    }),
    storyPost({
      id: 's-a',
      account_username: 'gaveho',
      category: 'ia',
      style: 'clay-3d',
      producer: 'claude',
      tags: ['hook'],
      topic: 'tema A',
      published_permalink: 'https://www.instagram.com/stories/gaveho/1',
      latest: snap({
        views: 200,
        reach: 180,
        replies: 10,
        shares: 4,
        navigation: 30,
        exits: 20,
      }),
    }),
    storyPost({
      id: 's-b',
      account_username: 'cadenza',
      account_label: 'Cadenza',
      category: 'ia',
      style: 'clay-3d',
      producer: null,
      tags: [],
      topic: 'tema B',
      published_permalink: 'https://www.instagram.com/stories/cadenza/2',
      latest: snap({
        views: 100,
        reach: null,
        replies: null,
        shares: 2,
        navigation: 10,
        exits: 5,
      }),
    }),
    storyPost({
      id: 's-c',
      account_username: 'gaveho',
      category: null,
      style: null,
      topic: 'tema C',
      latest: snap({
        views: 300,
        reach: 250,
        replies: 3,
        shares: null,
        navigation: null,
        exits: null,
      }),
    }),
    storyPost({
      id: 's-err',
      category: 'ia',
      style: 'clay-3d',
      latest: snap({ status: 'error', views: 9999, replies: 99, exits: 99 }),
    }),
    storyPost({
      id: 's-d',
      account_username: 'gaveho',
      category: 'cine',
      style: 'toon',
      latest: snap({ views: 50, reach: 40, replies: 0, exits: 1, navigation: 2 }),
    }),
    storyPost({
      id: 's-e',
      account_username: 'gaveho',
      category: 'cine',
      style: 'toon',
      latest: snap({ views: 10, reach: 8, replies: 1, exits: 0, navigation: 1 }),
    }),
    storyPost({
      id: 's-f',
      account_username: 'gaveho',
      category: 'cine',
      style: 'toon',
      latest: snap({ views: 5, reach: 4, replies: 0, exits: 0, navigation: 0 }),
    }),
  ]

  const stats = buildStoryRendimientoStats(posts)
  assert.equal(stats.totals.count, 7)
  assert.equal(stats.totals.withMetrics, 6)
  // views: (200+100+300+50+10+5)/6 = 110.833...
  assert.equal(stats.totals.avg_views, (200 + 100 + 300 + 50 + 10 + 5) / 6)
  // reach ignores null on s-b
  assert.equal(stats.totals.avg_reach, (180 + 250 + 40 + 8 + 4) / 5)
  // replies ignore null on s-b; 0 on s-d/s-f is a real zero
  assert.equal(stats.totals.avg_replies, (10 + 3 + 0 + 1 + 0) / 5)
  assert.equal(stats.totals.avg_shares, (4 + 2) / 2)
  assert.equal(stats.totals.avg_navigation, (30 + 10 + 2 + 1 + 0) / 5)
  assert.equal(stats.totals.avg_exits, (20 + 5 + 1 + 0 + 0) / 5)
  // exit rates only when both exits and views present: 20/200, 5/100, 1/50, 0/10, 0/5
  assert.equal(stats.totals.exit_rate, (0.1 + 0.05 + 0.02 + 0 + 0) / 5)
  // reply rates: 10/200, 3/300, 0/50, 1/10, 0/5 (s-b replies null)
  assert.equal(stats.totals.reply_rate, (0.05 + 0.01 + 0 + 0.1 + 0) / 5)

  const gaveho = stats.byAccount.find((r) => r.key === '@gaveho')!
  assert.equal(gaveho.count, 5)
  const cadenza = stats.byAccount.find((r) => r.key === '@cadenza')!
  assert.equal(cadenza.count, 1)
  assert.equal(cadenza.avg_reach, null)
  assert.equal(cadenza.avg_replies, null)

  const ia = stats.byCategory.find((r) => r.key === 'ia')!
  assert.equal(ia.count, 2)
  assert.ok(stats.byCategory.some((r) => r.key === '(sin categoría)' && r.count === 1))
  assert.equal(stats.byCategory.some((r) => r.avg_views === 5000), false)

  assert.deepEqual(
    stats.top5.map((r) => r.id),
    ['s-c', 's-a', 's-b', 's-d', 's-e'],
  )
  assert.equal(stats.top5[0].views, 300)
  assert.equal(stats.top5[0].replies, 3)
  assert.equal(stats.top5.some((r) => r.id === 'reel-should-not-count'), false)
  assert.equal(stats.top5.some((r) => r.id === 's-err'), false)

  const byStyle = stats.byWorking
  const clay = byStyle.find((r) => r.key === 'clay-3d')!
  assert.equal(clay.count, 2)
  assert.equal(clay.avg_views, 150)
  assert.equal(clay.avg_replies, 10) // s-b replies null ignored
  assert.equal(clay.avg_exits, 12.5)
  assert.ok(byStyle.some((r) => r.key === SIN_DATO_BUCKET && r.count === 1))

  const byProducer = aggregateStoryWorkingGroups(posts, 'producer')
  assert.ok(byProducer.some((r) => r.key === 'claude' && r.count === 1))
  assert.ok(byProducer.some((r) => r.key === SIN_DATO_BUCKET))

  const byTag = aggregateStoryWorkingGroups(posts, 'tag')
  assert.equal(byTag.find((r) => r.key === 'hook')!.count, 1)
})

test('storyRateFromLatest: requires views>0 and numerator present; zero is kept', () => {
  assert.equal(storyRateFromLatest(null, 100), null)
  assert.equal(storyRateFromLatest(5, null), null)
  assert.equal(storyRateFromLatest(5, 0), null)
  assert.equal(storyRateFromLatest(0, 50), 0)
  assert.equal(storyRateFromLatest(10, 200), 0.05)
})
