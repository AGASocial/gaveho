import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CORE_MEDIA_INSIGHTS_METRICS,
  fetchInstagramMediaInsights,
  MEDIA_INSIGHTS_METRICS,
} from './instagram-insights'

test('fetchInstagramMediaInsights: retries core metrics on incompatible metric (code 100)', async () => {
  const calls: string[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    calls.push(url)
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
