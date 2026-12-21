import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { maxVideoIngestBytes } from './media'
import { createSocialPosts, enforceStoryVideoLimits, PostError } from './posts'
import { MAX_STORY_VIDEO_BYTES, MAX_VIDEO_BYTES } from './video'
import type { CreatePostInput } from './validation'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

function box(type: string, ...payload: Uint8Array[]) {
  const body = Buffer.concat(payload)
  const head = Buffer.alloc(8)
  head.writeUInt32BE(body.length + 8)
  head.write(type, 4, 'latin1')
  return Buffer.concat([head, body])
}
function mvhd(seconds: number, timescale = 1000) {
  const b = Buffer.alloc(100)
  b.writeUInt32BE(timescale, 12)
  b.writeUInt32BE(Math.round(seconds * timescale), 16)
  return box('mvhd', b)
}
function trak(width: number, height: number) {
  const tkhd = Buffer.alloc(84)
  tkhd.writeUInt32BE(width * 65536, 76)
  tkhd.writeUInt32BE(height * 65536, 80)
  const hdlr = Buffer.alloc(24)
  hdlr.write('vide', 8, 'latin1')
  return box('trak', box('tkhd', tkhd), box('mdia', box('hdlr', hdlr)))
}
const ftyp = () => box('ftyp', Buffer.from('isom\0\0\0\0isommp41', 'latin1'))
const video = (seconds: number) => Buffer.concat([ftyp(), box('moov', mvhd(seconds), trak(1080, 1920)), box('mdat', Buffer.alloc(32))])

function mockStoredVideo(buf: Buffer) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase()
    if (method === 'HEAD') {
      return new Response(null, { status: 200, headers: { 'content-length': String(buf.length) } })
    }
    const range = new Headers(init?.headers).get('range')
    if (range) {
      const m = /bytes=(\d+)-(\d+)/.exec(range)
      const start = m ? Number(m[1]) : 0
      const end = m ? Number(m[2]) : buf.length - 1
      return new Response(new Uint8Array(buf.subarray(start, end + 1)), { status: 206 })
    }
    return new Response(new Uint8Array(buf), { status: 200 })
  }) as typeof fetch
}

test('enforceStoryVideoLimits accepts a 45 s stored video and rejects a 90 s Reel-length clip', async () => {
  mockStoredVideo(video(45))
  await enforceStoryVideoLimits('https://cdn.example/reels/ok.mp4')
  mockStoredVideo(video(90))
  await assert.rejects(enforceStoryVideoLimits('https://cdn.example/reels/long.mp4'), (err: unknown) => {
    assert.ok(err instanceof PostError)
    assert.equal(err.status, 422)
    assert.match(err.message, /60 seconds/)
    return true
  })
})

test('enforceStoryVideoLimits skips photo stories', async () => {
  await enforceStoryVideoLimits('https://cdn.example/posts/a.jpg')
})

test('enforceStoryVideoLimits rejects stored Story videos over 100 MB', async () => {
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if ((init?.method ?? 'GET').toUpperCase() === 'HEAD') {
      return new Response(null, { status: 200, headers: { 'content-length': String(MAX_STORY_VIDEO_BYTES + 1) } })
    }
    return new Response(null, { status: 206 })
  }) as typeof fetch
  await assert.rejects(enforceStoryVideoLimits('https://cdn.example/reels/huge.mp4'), /100 MB/)
})

test('createSocialPosts rejects alsoAccountIds for stories with 400', async () => {
  const input: CreatePostInput = {
    accountId: '11111111-1111-4111-8111-111111111111',
    caption: '',
    mediaUrls: ['https://example.com/x.jpg'],
    mode: 'draft',
    scheduledAt: null,
    mediaType: 'story',
    coverUrl: null,
    thumbOffset: null,
    shareToFeed: true,
    tiktok: null,
    youtube: null,
    alsoAccountIds: ['22222222-2222-4222-8222-222222222222'],
  }
  await assert.rejects(createSocialPosts(input, null), (err: unknown) => {
    assert.ok(err instanceof PostError)
    assert.equal(err.status, 400)
    assert.match(err.message, /cross-posted/)
    return true
  })
})

test('story video URL ingest caps downloads at 100 MB', () => {
  assert.equal(maxVideoIngestBytes('story'), MAX_STORY_VIDEO_BYTES)
  assert.equal(maxVideoIngestBytes('reel'), MAX_VIDEO_BYTES)
  assert.equal(MAX_STORY_VIDEO_BYTES, 100 * 1024 * 1024)
})
