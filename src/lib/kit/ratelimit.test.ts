import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  KIT_DOWNLOAD_LIMIT,
  KIT_RATE_WINDOW_MS,
  KIT_WRITE_LIMIT,
  checkKitRateLimit,
  checkMemoryKitRateLimit,
  resetMemoryKitRateLimit,
  setKitRatelimitForTests,
} from './ratelimit'

afterEach(() => {
  resetMemoryKitRateLimit()
  setKitRatelimitForTests(null)
})

test('in-memory kit write limit allows KIT_WRITE_LIMIT then 429', () => {
  resetMemoryKitRateLimit()
  const ip = '203.0.113.10'
  const t0 = Date.parse('2026-12-18T12:00:00Z')
  for (let i = 0; i < KIT_WRITE_LIMIT; i++) {
    const r = checkMemoryKitRateLimit('write', ip, t0 + i)
    assert.equal(r.ok, true, `request ${i + 1} should succeed`)
  }
  const blocked = checkMemoryKitRateLimit('write', ip, t0 + KIT_WRITE_LIMIT)
  assert.equal(blocked.ok, false)
  if (!blocked.ok) {
    assert.equal(blocked.status, 429)
    assert.ok(blocked.headers?.['Retry-After'])
    assert.equal(blocked.headers?.['X-RateLimit-Remaining'], '0')
  }
})

test('in-memory kit download limit is independent and slides after the window', () => {
  resetMemoryKitRateLimit()
  const ip = '203.0.113.11'
  const t0 = Date.parse('2026-12-18T12:00:00Z')
  for (let i = 0; i < KIT_DOWNLOAD_LIMIT; i++) {
    assert.equal(checkMemoryKitRateLimit('download', ip, t0).ok, true)
  }
  assert.equal(checkMemoryKitRateLimit('download', ip, t0 + 1).ok, false)
  assert.equal(checkMemoryKitRateLimit('write', ip, t0 + 1).ok, true)
  assert.equal(checkMemoryKitRateLimit('download', ip, t0 + KIT_RATE_WINDOW_MS + 1).ok, true)
})

test('when Upstash is configured but errors at runtime, fail closed with 503', async () => {
  setKitRatelimitForTests({
    configured: true,
    writeClient: {
      limit: async () => {
        throw new Error('redis down')
      },
    },
    downloadClient: {
      limit: async () => {
        throw new Error('redis down')
      },
    },
  })
  const r = await checkKitRateLimit('write', '203.0.113.12')
  assert.equal(r.ok, false)
  if (!r.ok) {
    assert.equal(r.status, 503)
    assert.match(r.error, /temporarily unavailable/i)
  }
  assert.equal(checkMemoryKitRateLimit('write', '203.0.113.12').ok, true)
})

test('when Upstash is not configured, uses in-memory limiter', async () => {
  setKitRatelimitForTests({ configured: false })
  resetMemoryKitRateLimit()
  const r = await checkKitRateLimit('download', '203.0.113.13')
  assert.equal(r.ok, true)
})
