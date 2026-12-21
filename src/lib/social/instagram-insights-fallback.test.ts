import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CORE_MEDIA_INSIGHTS_METRICS,
  CORE_STORY_INSIGHTS_METRICS,
  fetchInstagramMediaInsights,
  MEDIA_INSIGHTS_METRICS,
  META_INSIGHTS_FETCH_TIMEOUT_MS,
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
    if (calls.length === 1) {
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
    assert.equal(calls.length, 2)
    assert.ok(calls[0].includes([...STORY_INSIGHTS_METRICS].join(',')))
    assert.ok(calls[1].includes([...CORE_STORY_INSIGHTS_METRICS].join(',')))
    assert.ok(!calls[1].includes('likes'))
    assert.equal(result.media_type, 'story')
    assert.equal(result.metrics.views, 20)
    assert.equal(result.metrics.replies, 2)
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
