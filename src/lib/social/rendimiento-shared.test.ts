import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  aggregateWorkingGroups,
  chicagoDateKey,
  compareNullableNumber,
  engagementRateFromLatest,
  formatChicago,
  isRendimientoPostId,
  mergePostContentFields,
  SIN_DATO_BUCKET,
  storyCaptureState,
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
