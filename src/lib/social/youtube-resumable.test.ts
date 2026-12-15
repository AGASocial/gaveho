import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  YOUTUBE_CHUNK_MULTIPLE,
  YOUTUBE_CHUNK_RESERVE_MS,
  YOUTUBE_CHUNK_SIZE,
  YOUTUBE_MIN_START_BUDGET_MS,
  YouTubeApiError,
  clampUploadOffset,
  isYouTubeNearCompleteUpload,
  parseResumeIncompleteOffset,
  queryUploadOffset,
  reconciledUploadOffset,
  shouldRecreateYouTubeSessionOnExpired,
  streamResumableUpload,
  uploadResumableChunk,
} from './youtube'
import { nextYouTubeStallCountAfterInvocation } from './youtube-store'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

type Call = {
  url: string
  method: string
  headers: Record<string, string>
  body: unknown
  redirect?: RequestRedirect
}

function mockFetch(handler: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof init?.body === 'string' ? init.body : null
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
      ),
      body: raw && raw.startsWith('{') ? JSON.parse(raw) : init?.body ?? null,
      redirect: init?.redirect,
    }
    calls.push(call)
    return handler(call)
  }) as typeof fetch
  return calls
}

const SESSION = 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=resumable-test'

test('regression: session URI PUTs use redirect:manual (308 Resume Incomplete)', async () => {
  const calls = mockFetch(() => new Response(null, { status: 308, headers: { range: 'bytes=0-1023' } }))
  const mid = await queryUploadOffset(SESSION, 5000, 'tok')
  assert.equal(mid.status, 'incomplete')
  if (mid.status === 'incomplete') assert.equal(mid.bytesUploaded, 1024)
  assert.equal(calls[0]?.redirect, 'manual')

  const chunkCalls = mockFetch(() => new Response(null, { status: 308, headers: { range: 'bytes=0-99' } }))
  const chunk = await uploadResumableChunk({
    sessionUri: SESSION,
    accessToken: 'tok',
    bytes: new Uint8Array(100),
    start: 0,
    total: 1000,
  })
  assert.equal(chunk.done, false)
  if (!chunk.done) assert.equal(chunk.nextOffset, 100)
  assert.equal(chunkCalls[0]?.redirect, 'manual')
})

test('308 without Range on status query means 0 bytes', async () => {
  mockFetch(() => new Response(null, { status: 308 }))
  const mid = await queryUploadOffset(SESSION, 5000, 'tok')
  assert.equal(mid.status, 'incomplete')
  if (mid.status === 'incomplete') assert.equal(mid.bytesUploaded, 0)
  assert.equal(parseResumeIncompleteOffset(null, { totalBytes: 100, missingMeans: 'zero', fallbackOffset: 50 }), 0)
})

test('chunk PUT 308 without Range does not invent end+1', async () => {
  mockFetch(() => new Response(null, { status: 308 }))
  const chunk = await uploadResumableChunk({
    sessionUri: SESSION,
    accessToken: 'tok',
    bytes: new Uint8Array(100),
    start: 200,
    total: 1000,
  })
  assert.equal(chunk.done, false)
  if (!chunk.done) assert.equal(chunk.nextOffset, 200)
})

test('chunk PUT 308 Range may accept fewer bytes than sent', async () => {
  mockFetch(() => new Response(null, { status: 308, headers: { range: 'bytes=0-49' } }))
  const chunk = await uploadResumableChunk({
    sessionUri: SESSION,
    accessToken: 'tok',
    bytes: new Uint8Array(100),
    start: 0,
    total: 1000,
  })
  assert.equal(chunk.done, false)
  if (!chunk.done) assert.equal(chunk.nextOffset, 50)
})

test('200/201 completes upload with video id', async () => {
  mockFetch(() => new Response(JSON.stringify({ id: 'vidOk', status: { privacyStatus: 'private' } }), { status: 200 }))
  const done = await uploadResumableChunk({
    sessionUri: SESSION,
    accessToken: 'tok',
    bytes: new Uint8Array(10),
    start: 0,
    total: 10,
  })
  assert.equal(done.done, true)
  if (done.done) assert.equal(done.videoId, 'vidOk')
})

test('unexpected 3xx other than 308 is an error', async () => {
  mockFetch(() => new Response(null, { status: 301, headers: { location: 'https://evil.example/' } }))
  await assert.rejects(
    queryUploadOffset(SESSION, 100, 'tok', { sleep: async () => {}, random: () => 0.5 }),
    (e: unknown) => e instanceof YouTubeApiError && e.code === 'unexpected_redirect' && e.status === 301,
  )
})

test('5xx chunk PUT retries with injectable sleep then succeeds', async () => {
  let puts = 0
  const sleeps: number[] = []
  mockFetch(() => {
    puts++
    if (puts < 3) return new Response(JSON.stringify({ error: { message: 'busy' } }), { status: 503 })
    return new Response(null, { status: 308, headers: { range: 'bytes=0-9' } })
  })
  const result = await uploadResumableChunk({
    sessionUri: SESSION,
    accessToken: 'tok',
    bytes: new Uint8Array(10),
    start: 0,
    total: 100,
    deps: {
      sleep: async (ms) => {
        sleeps.push(ms)
      },
      random: () => 0.5, // jitter factor 1.0 → exact base delays
    },
  })
  assert.equal(result.done, false)
  if (!result.done) assert.equal(result.nextOffset, 10)
  assert.equal(puts, 3)
  assert.deepEqual(sleeps, [500, 1500])
})

test('network error mid-chunk reconciles via status query', async () => {
  let dataPuts = 0
  const progressed: number[] = []
  mockFetch((call) => {
    const range = call.headers['content-range'] ?? ''
    if (range.includes('*/')) {
      // Google already accepted the first chunk despite the client seeing a network error.
      return new Response(null, { status: 308, headers: { range: 'bytes=0-4095' } })
    }
    dataPuts++
    // All retries of the first chunk (bytes 0-…) fail; later ranges succeed.
    if (range.startsWith('bytes 0-')) {
      throw Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
      })
    }
    return new Response(JSON.stringify({ id: 'vidReconciled', status: { privacyStatus: 'private' } }), {
      status: 200,
    })
  })
  const result = await streamResumableUpload({
    sessionUri: SESSION,
    accessToken: 'tok',
    videoUrl: 'https://example.com/v.mp4',
    totalBytes: 5000,
    startOffset: 0,
    budgetMs: 60_000,
    chunkSize: YOUTUBE_CHUNK_SIZE,
    fetchRange: async (start, end) => new Uint8Array(end - start + 1),
    onProgress: async (n) => {
      progressed.push(n)
    },
    deps: { sleep: async () => {}, random: () => 0.5 },
  })
  assert.equal(result.done, true)
  if (result.done) assert.equal(result.videoId, 'vidReconciled')
  assert.ok(progressed.includes(4096))
  assert.ok(dataPuts >= 2)
})

test('404/410 on status query throws session_expired', async () => {
  mockFetch(() => new Response(JSON.stringify({ error: { message: 'gone' } }), { status: 410 }))
  await assert.rejects(
    queryUploadOffset(SESSION, 1000, 'tok'),
    (e: unknown) => e instanceof YouTubeApiError && e.code === 'session_expired' && e.status === 410,
  )
  mockFetch(() => new Response(JSON.stringify({ error: { message: 'missing' } }), { status: 404 }))
  await assert.rejects(
    queryUploadOffset(SESSION, 1000, 'tok'),
    (e: unknown) => e instanceof YouTubeApiError && e.code === 'session_expired' && e.status === 404,
  )
})

test('budget exhaustion returns in_progress with correct offset', async () => {
  let now = 1_000_000
  mockFetch(() => new Response(null, { status: 308, headers: { range: `bytes=0-${YOUTUBE_CHUNK_SIZE - 1}` } }))
  const result = await streamResumableUpload({
    sessionUri: SESSION,
    accessToken: 'tok',
    videoUrl: 'https://example.com/v.mp4',
    totalBytes: YOUTUBE_CHUNK_SIZE * 4,
    startOffset: 0,
    budgetMs: 50_000,
    fetchRange: async (start, end) => new Uint8Array(end - start + 1),
    deps: {
      now: () => now,
      sleep: async () => {},
      // After first chunk, jump clock past reserve so the next chunk is not started.
      random: () => 0.5,
    },
    onProgress: async () => {
      now += 45_000
    },
  })
  assert.equal(result.done, false)
  assert.equal(result.bytesUploaded, YOUTUBE_CHUNK_SIZE)
  assert.equal(result.chunksSent, 1)
})

test('budget below reserve sends zero chunks and must not bump stall', async () => {
  assert.ok(YOUTUBE_MIN_START_BUDGET_MS > YOUTUBE_CHUNK_RESERVE_MS)
  let puts = 0
  mockFetch(() => {
    puts++
    return new Response(null, { status: 308, headers: { range: 'bytes=0-0' } })
  })
  const result = await streamResumableUpload({
    sessionUri: SESSION,
    accessToken: 'tok',
    videoUrl: 'https://example.com/v.mp4',
    totalBytes: YOUTUBE_CHUNK_SIZE * 2,
    startOffset: 0,
    budgetMs: YOUTUBE_CHUNK_RESERVE_MS - 1_000,
    fetchRange: async (start, end) => new Uint8Array(end - start + 1),
    deps: { now: () => 1_000_000, sleep: async () => {}, random: () => 0.5 },
  })
  assert.equal(result.done, false)
  assert.equal(result.chunksSent, 0)
  assert.equal(result.bytesUploaded, 0)
  assert.equal(puts, 0)
  assert.equal(
    nextYouTubeStallCountAfterInvocation({
      prevBytes: 0,
      bytesUploaded: 0,
      stallCount: 2,
      chunksSent: 0,
    }),
    2,
  )
})

test('near-complete 404 yields outcome_unknown (no session recreate)', async () => {
  const total = YOUTUBE_CHUNK_SIZE + 1000
  const near = total - 100
  assert.equal(isYouTubeNearCompleteUpload(near, total), true)
  assert.equal(
    shouldRecreateYouTubeSessionOnExpired({ bytesUploaded: near, totalBytes: total }),
    false,
  )
  assert.equal(
    shouldRecreateYouTubeSessionOnExpired({
      bytesUploaded: 0,
      totalBytes: total,
      wasFinalChunkPut: true,
    }),
    false,
  )
  assert.equal(
    shouldRecreateYouTubeSessionOnExpired({ bytesUploaded: 0, totalBytes: total }),
    true,
  )

  mockFetch(() => new Response(JSON.stringify({ error: { message: 'gone' } }), { status: 404 }))
  await assert.rejects(
    uploadResumableChunk({
      sessionUri: SESSION,
      accessToken: 'tok',
      bytes: new Uint8Array(1000),
      start: YOUTUBE_CHUNK_SIZE,
      total,
    }),
    (e: unknown) => e instanceof YouTubeApiError && e.code === 'outcome_unknown' && e.status === 404,
  )
})

test('status-query offset 0 is honored (not treated as falsy)', async () => {
  mockFetch(() => new Response(null, { status: 308 }))
  const mid = await queryUploadOffset(SESSION, 5000, 'tok')
  assert.equal(mid.status, 'incomplete')
  if (mid.status === 'incomplete') assert.equal(mid.bytesUploaded, 0)

  // Regression: `0 || fallback` would keep a stale local offset.
  assert.equal(reconciledUploadOffset(0, 12_345), 0)
  assert.equal(reconciledUploadOffset(100, 12_345), 100)
})

test('chunk size must be multiple of 256 KiB; last short chunk Content-Range correct', async () => {
  assert.equal(YOUTUBE_CHUNK_SIZE % YOUTUBE_CHUNK_MULTIPLE, 0)
  await assert.rejects(
    streamResumableUpload({
      sessionUri: SESSION,
      accessToken: 'tok',
      videoUrl: 'https://example.com/v.mp4',
      totalBytes: 1000,
      startOffset: 0,
      budgetMs: 10_000,
      chunkSize: 1000,
      fetchRange: async () => new Uint8Array(1),
    }),
    /multiple of 256 KiB/i,
  )

  const size = YOUTUBE_CHUNK_SIZE + 1500
  const ranges: string[] = []
  mockFetch((call) => {
    const cr = call.headers['content-range'] ?? ''
    if (!cr.includes('*/')) ranges.push(cr)
    // Final short chunk: bytes CHUNK-(size-1)/size
    if (cr === `bytes ${YOUTUBE_CHUNK_SIZE}-${size - 1}/${size}`) {
      return new Response(JSON.stringify({ id: 'vidLast', status: { privacyStatus: 'private' } }), { status: 200 })
    }
    const m = /bytes\s+(\d+)-(\d+)\//.exec(cr)
    const end = m ? Number(m[2]) : 0
    return new Response(null, { status: 308, headers: { range: `bytes=0-${end}` } })
  })
  const result = await streamResumableUpload({
    sessionUri: SESSION,
    accessToken: 'tok',
    videoUrl: 'https://example.com/v.mp4',
    totalBytes: size,
    startOffset: 0,
    budgetMs: 120_000,
    fetchRange: async (start, end) => new Uint8Array(end - start + 1),
    deps: { sleep: async () => {}, random: () => 0.5 },
  })
  assert.equal(result.done, true)
  if (result.done) assert.equal(result.videoId, 'vidLast')
  assert.ok(ranges.some((r) => r === `bytes ${YOUTUBE_CHUNK_SIZE}-${size - 1}/${size}`))
  assert.ok(ranges.some((r) => r === `bytes 0-${YOUTUBE_CHUNK_SIZE - 1}/${size}`))
})

test('parseResumeIncompleteOffset + clampUploadOffset helpers', () => {
  assert.equal(parseResumeIncompleteOffset('bytes=0-99', { totalBytes: 200, missingMeans: 'zero', fallbackOffset: 0 }), 100)
  assert.equal(parseResumeIncompleteOffset(null, { totalBytes: 200, missingMeans: 'unchanged', fallbackOffset: 40 }), 40)
  assert.equal(clampUploadOffset(999, 100), 100)
  assert.equal(clampUploadOffset(-1, 100), 0)
})

test('status query complete after failed chunk PUT finalizes', async () => {
  let puts = 0
  mockFetch((call) => {
    const range = call.headers['content-range'] ?? ''
    if (range.includes('*/')) {
      return new Response(JSON.stringify({ id: 'vidDone', status: { privacyStatus: 'private' } }), { status: 200 })
    }
    puts++
    throw new TypeError('fetch failed')
  })
  const result = await streamResumableUpload({
    sessionUri: SESSION,
    accessToken: 'tok',
    videoUrl: 'https://example.com/v.mp4',
    totalBytes: 5000,
    startOffset: 0,
    budgetMs: 60_000,
    chunkSize: YOUTUBE_CHUNK_SIZE,
    fetchRange: async (start, end) => new Uint8Array(end - start + 1),
    deps: { sleep: async () => {}, random: () => 0.5 },
  })
  assert.equal(result.done, true)
  if (result.done) assert.equal(result.videoId, 'vidDone')
  assert.ok(puts >= 1)
})
