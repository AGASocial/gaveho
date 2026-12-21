import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MetaApiError } from './instagram'
import {
  computeInsightsFetchTimeoutMs,
  CORE_MEDIA_INSIGHTS_METRICS,
  CORE_STORY_INSIGHTS_METRICS,
  EmptyStoryInsightsError,
  fetchInstagramMediaInsights,
  isInsufficientStoryViewersError,
  MEDIA_INSIGHTS_METRICS,
  META_INSIGHTS_FETCH_TIMEOUT_MS,
  MID_STORY_INSIGHTS_METRICS,
  parseStoryNavigationBreakdown,
  STORY_INSIGHTS_METRICS,
} from './instagram-insights'

test('fetchInstagramMediaInsights: retries core metrics on incompatible metric (code 100)', async () => {
  const calls: string[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push(url)
    assert.ok(init?.signal, 'insights fetch must pass AbortSignal')
    if (calls.length === 1) {
      return new Response(
        JSON.stringify({
          error: {
            code: 100,
            message: '(#100) metric total_interactions is not available for this media',
          },
        }),
        { status: 400 },
      )
    }
    return new Response(
      JSON.stringify({
        data: [
          { name: 'views', values: [{ value: 42 }] },
          { name: 'likes', values: [{ value: 3 }] },
        ],
      }),
      { status: 200 },
    )
  }) as typeof fetch

  try {
    const result = await fetchInstagramMediaInsights(
      { token: 'test-token', host: 'facebook' },
      'media-1',
      'image',
    )
    assert.equal(calls.length, 2)
    assert.ok(calls[0].includes([...MEDIA_INSIGHTS_METRICS].join(',')))
    assert.ok(calls[1].includes([...CORE_MEDIA_INSIGHTS_METRICS].join(',')))
    assert.equal(result.metrics.views, 42)
    assert.equal(result.metrics.likes, 3)
    assert.deepEqual(result.metrics_fallback, [...CORE_MEDIA_INSIGHTS_METRICS])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('fetchInstagramMediaInsights: stories retry Story core metrics, not Feed likes/comments/saved', async () => {
  const calls: string[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    calls.push(url)
    if (url.includes('breakdown=story_navigation_action_type')) {
      return new Response(
        JSON.stringify({
          data: [
            {
              name: 'navigation',
              total_value: {
                value: 7,
                breakdowns: [
                  {
                    results: [
                      { dimension_values: ['TAP_FORWARD'], value: 4 },
                      { dimension_values: ['tap_back'], value: 1 },
                      { dimension_values: ['tap_exit'], value: 1 },
                      { dimension_values: ['swipe_forward'], value: 1 },
                    ],
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      )
    }
    if (calls.filter((c) => !c.includes('breakdown=')).length === 1) {
      return new Response(
        JSON.stringify({
          error: { code: 100, message: '(#100) metric follows is not available for this media' },
        }),
        { status: 400 },
      )
    }
    if (calls.filter((c) => !c.includes('breakdown=')).length === 2) {
      return new Response(
        JSON.stringify({
          error: { code: 100, message: '(#100) metric navigation is not available for this media' },
        }),
        { status: 400 },
      )
    }
    return new Response(
      JSON.stringify({
        data: [
          { name: 'views', values: [{ value: 20 }] },
          { name: 'reach', values: [{ value: 18 }] },
          { name: 'replies', values: [{ value: 2 }] },
        ],
      }),
      { status: 200 },
    )
  }) as typeof fetch

  try {
    const result = await fetchInstagramMediaInsights(
      { token: 'test-token', host: 'facebook' },
      'story-1',
      'story',
    )
    const metricCalls = calls.filter((c) => !c.includes('breakdown='))
    assert.equal(metricCalls.length, 3)
    assert.ok(metricCalls[0].includes([...STORY_INSIGHTS_METRICS].join(',')))
    assert.ok(metricCalls[1].includes([...MID_STORY_INSIGHTS_METRICS].join(',')))
    assert.ok(metricCalls[2].includes([...CORE_STORY_INSIGHTS_METRICS].join(',')))
    assert.ok(!metricCalls[2].includes('likes'))
    assert.ok(calls.some((c) => c.includes('metric=navigation&breakdown=story_navigation_action_type')))
    assert.ok(!calls.some((c) => c.includes('breakdown=') && c.includes('views')))
    assert.equal(result.media_type, 'story')
    assert.equal(result.metrics.views, 20)
    assert.equal(result.metrics.replies, 2)
    assert.equal(result.metrics.taps_forward, 4)
    assert.equal(result.metrics.exits, 1)
    assert.deepEqual(result.metrics_fallback, [...CORE_STORY_INSIGHTS_METRICS])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('fetchInstagramMediaInsights: AbortSignal.timeout is wired (hung call → TimeoutError)', async () => {
  assert.equal(META_INSIGHTS_FETCH_TIMEOUT_MS, 15_000)
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    assert.ok(init?.signal, 'must pass AbortSignal.timeout')
    const err = Object.assign(new Error('The operation was aborted due to timeout'), {
      name: 'TimeoutError',
    })
    throw err
  }) as typeof fetch

  try {
    await assert.rejects(
      () =>
        fetchInstagramMediaInsights({ token: 'test-token', host: 'facebook' }, 'media-1', 'image'),
      (err: unknown) => err instanceof Error && err.name === 'TimeoutError',
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('parseStoryNavigationBreakdown maps tap/swipe actions case-insensitively', () => {
  const parsed = parseStoryNavigationBreakdown({
    data: [
      {
        name: 'navigation',
        total_value: {
          breakdowns: [
            {
              results: [
                { dimension_values: ['Tap_Forward'], value: 9 },
                { dimension_values: ['TAP_BACK'], value: 2 },
                { dimension_values: ['tap_exit'], value: 3 },
                { dimension_values: ['SWIPE_FORWARD'], value: 1 },
              ],
            },
          ],
        },
      },
    ],
  })
  assert.deepEqual(parsed, {
    taps_forward: 9,
    taps_back: 2,
    exits: 3,
    swipe_forward: 1,
  })
})

test('isInsufficientStoryViewersError: code 10 + not enough viewers, not permission loss', () => {
  const viewers = new MetaApiError(10, '(#10) Not enough viewers for the media to show insights')
  assert.equal(isInsufficientStoryViewersError(viewers), true)
  assert.equal(
    isInsufficientStoryViewersError(
      new MetaApiError(10, '(#10) Application does not have permission for this action'),
    ),
    false,
  )
  assert.equal(isInsufficientStoryViewersError(new MetaApiError(100, 'Not enough viewers')), false)
})

test('fetchInstagramMediaInsights: story breakdown failure keeps main metrics', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('breakdown=story_navigation_action_type')) {
      return new Response(JSON.stringify({ error: { code: 1, message: 'breakdown failed' } }), {
        status: 400,
      })
    }
    return new Response(
      JSON.stringify({
        data: [
          { name: 'views', values: [{ value: 40 }] },
          { name: 'reach', values: [{ value: 30 }] },
          { name: 'replies', values: [{ value: 1 }] },
          { name: 'navigation', values: [{ value: 12 }] },
        ],
      }),
      { status: 200 },
    )
  }) as typeof fetch

  try {
    const result = await fetchInstagramMediaInsights(
      { token: 'test-token', host: 'facebook' },
      'story-2',
      'story',
    )
    assert.equal(result.metrics.views, 40)
    assert.equal(result.metrics.navigation, 12)
    assert.equal(result.metrics.taps_forward, undefined)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('fetchInstagramMediaInsights: story success requests breakdown in a separate call', async () => {
  const calls: string[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    calls.push(url)
    if (url.includes('breakdown=story_navigation_action_type')) {
      assert.ok(!url.includes('views'))
      return new Response(
        JSON.stringify({
          data: [
            {
              name: 'navigation',
              total_value: {
                value: 5,
                breakdowns: [{ results: [{ dimension_values: ['tap_exit'], value: 5 }] }],
              },
            },
          ],
        }),
        { status: 200 },
      )
    }
    return new Response(
      JSON.stringify({
        data: [
          { name: 'views', total_value: { value: 11 } },
          { name: 'follows', values: [{ value: 2 }] },
          { name: 'profile_visits', values: [{ value: 3 }] },
        ],
      }),
      { status: 200 },
    )
  }) as typeof fetch

  try {
    const result = await fetchInstagramMediaInsights(
      { token: 'test-token', host: 'instagram' },
      'story-3',
      'story',
    )
    assert.equal(calls.length, 2)
    assert.ok(calls[0].includes([...STORY_INSIGHTS_METRICS].join(',')))
    assert.equal(result.metrics.views, 11)
    assert.equal(result.metrics.follows, 2)
    assert.equal(result.metrics.profile_visits, 3)
    assert.equal(result.metrics.exits, 5)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('fetchInstagramMediaInsights: empty Story payload is rejected instead of an all-null ok result', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('breakdown=story_navigation_action_type')) {
      throw new Error('breakdown should not run for an empty Story payload')
    }
    return new Response(JSON.stringify({ data: [] }), { status: 200 })
  }) as typeof fetch

  try {
    await assert.rejects(
      () =>
        fetchInstagramMediaInsights({ token: 'test-token', host: 'facebook' }, 'story-empty', 'story'),
      (err: unknown) => err instanceof EmptyStoryInsightsError,
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('computeInsightsFetchTimeoutMs: min(default, request, remaining) and 0 after deadline', () => {
  assert.equal(computeInsightsFetchTimeoutMs(undefined, 0), META_INSIGHTS_FETCH_TIMEOUT_MS)
  assert.equal(
    computeInsightsFetchTimeoutMs({ requestTimeoutMs: 8_000 }, 0),
    8_000,
  )
  assert.equal(
    computeInsightsFetchTimeoutMs({ deadlineMs: 5_000, requestTimeoutMs: 8_000 }, 1_000),
    4_000,
  )
  assert.equal(computeInsightsFetchTimeoutMs({ deadlineMs: 1_000 }, 1_000), 0)
  assert.equal(computeInsightsFetchTimeoutMs({ deadlineMs: 900 }, 1_000), 0)
})

test('fetchInstagramMediaInsights: expired deadline skips Graph and times out', async () => {
  let calls = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    calls++
    return new Response(JSON.stringify({ data: [] }), { status: 200 })
  }) as typeof fetch

  try {
    await assert.rejects(
      () =>
        fetchInstagramMediaInsights(
          { token: 'test-token', host: 'facebook' },
          'story-deadline',
          'story',
          { deadlineMs: Date.now() - 1 },
        ),
      (err: unknown) => err instanceof Error && err.name === 'TimeoutError',
    )
    assert.equal(calls, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('fetchInstagramMediaInsights: remaining deadline caps AbortSignal timeout', async () => {
  const originalFetch = globalThis.fetch
  const timeouts: number[] = []
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    assert.ok(init?.signal)
    timeouts.push(1)
    return new Response(
      JSON.stringify({
        data: [{ name: 'views', values: [{ value: 9 }] }],
      }),
      { status: 200 },
    )
  }) as typeof fetch

  try {
    const result = await fetchInstagramMediaInsights(
      { token: 'test-token', host: 'facebook' },
      'media-deadline',
      'image',
      { deadlineMs: Date.now() + 2_500, requestTimeoutMs: 8_000 },
    )
    assert.equal(result.metrics.views, 9)
    assert.equal(timeouts.length, 1)
    const remaining = computeInsightsFetchTimeoutMs(
      { deadlineMs: Date.now() + 2_500, requestTimeoutMs: 8_000 },
    )
    assert.ok(remaining > 0)
    assert.ok(remaining <= 2_500)
  } finally {
    globalThis.fetch = originalFetch
  }
})
