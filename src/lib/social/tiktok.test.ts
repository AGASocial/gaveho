import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  TIKTOK_MAX_CHUNK,
  TIKTOK_MAX_CHUNKS,
  TIKTOK_MAX_FINAL_CHUNK,
  TIKTOK_MIN_CHUNK,
  TikTokApiError,
  buildAuthorizeUrl,
  buildPostInfo,
  chunkPlan,
  chunkRanges,
  classifyPublishStatus,
  defaultTikTokMode,
  initVideoPost,
  isTransientTikTokError,
  parseTikTokOptions,
  resolveTikTokMode,
  tiktokAgentFields,
  tiktokPermalink,
  waitForTikTokPublish,
} from './tiktok'
import { parseCreatePost } from './validation'

const MB = 1024 * 1024
const creator = { creator_username: 'gaveho', privacy_level_options: ['SELF_ONLY', 'PUBLIC_TO_EVERYONE'] as ('SELF_ONLY' | 'PUBLIC_TO_EVERYONE')[] }

const realFetch = globalThis.fetch
const savedEnv = { mode: process.env.TIKTOK_DEFAULT_MODE, upload: process.env.TIKTOK_UPLOAD_MODE }
afterEach(() => {
  globalThis.fetch = realFetch
  for (const [key, v] of [['TIKTOK_DEFAULT_MODE', savedEnv.mode], ['TIKTOK_UPLOAD_MODE', savedEnv.upload]] as const) {
    if (v === undefined) delete process.env[key]
    else process.env[key] = v
  }
})

test('chunkPlan: small files are one chunk; big files use 10 MB chunks with the remainder in the last', () => {
  assert.deepEqual(chunkPlan(3 * MB), { chunkSize: 3 * MB, totalChunkCount: 1 })
  assert.deepEqual(chunkPlan(10 * MB), { chunkSize: 10 * MB, totalChunkCount: 1 })
  const plan = chunkPlan(25 * MB)
  assert.deepEqual(plan, { chunkSize: 10 * MB, totalChunkCount: 2 })
  const ranges = chunkRanges(25 * MB, plan)
  assert.deepEqual(ranges, [{ start: 0, end: 10 * MB - 1 }, { start: 10 * MB, end: 25 * MB - 1 }])
  assert.throws(() => chunkPlan(0))
})

test('parseTikTokOptions accepts snake and camel case and rejects bad values', () => {
  assert.deepEqual(parseTikTokOptions(null), { ok: true, value: null })
  assert.deepEqual(parseTikTokOptions({ privacyLevel: 'SELF_ONLY', disable_comment: true, isAigc: true }), {
    ok: true,
    value: { privacy_level: 'SELF_ONLY', disable_comment: true, is_aigc: true },
  })
  assert.equal(parseTikTokOptions({ privacy_level: 'EVERYONE' }).ok, false)
  assert.equal(parseTikTokOptions({ disable_duet: 'yes' }).ok, false)
  assert.equal(parseTikTokOptions([]).ok, false)
})

test('buildPostInfo defaults to SELF_ONLY and honors creator restrictions', () => {
  const info = buildPostInfo({ caption: 'hola', options: null, creator: { ...creator, duet_disabled: true }, coverTimestampMs: 1500 })
  assert.equal(info.privacy_level, 'SELF_ONLY')
  assert.equal(info.disable_duet, true)
  assert.equal(info.video_cover_timestamp_ms, 1500)
  assert.throws(() => buildPostInfo({ caption: '', options: { privacy_level: 'FOLLOWER_OF_CREATOR' }, creator }), /not available/)
  assert.throws(() => buildPostInfo({ caption: '', options: { brand_content_toggle: true }, creator }), /Branded/)
})

test('authorize URL carries scopes, state and redirect uri', () => {
  const url = new URL(buildAuthorizeUrl({ clientKey: 'ck', redirectUri: 'https://gaveho.com/api/admin/social/tiktok/callback', state: 's1' }))
  assert.equal(url.origin + url.pathname, 'https://www.tiktok.com/v2/auth/authorize/')
  assert.equal(url.searchParams.get('scope'), 'user.info.basic,video.publish,video.upload')
  assert.equal(url.searchParams.get('state'), 's1')
  assert.equal(url.searchParams.get('response_type'), 'code')
})

test('permalink only with a username', () => {
  assert.equal(tiktokPermalink('gaveho', '123'), 'https://www.tiktok.com/@gaveho/video/123')
})

test('parseCreatePost keeps old payloads working and parses tiktok + alsoAccountIds', () => {
  const prefix = 'https://x.supabase.co/storage/v1/object/public/gaveho-social/'
  const base = { accountId: '11111111-1111-4111-8111-111111111111', caption: 'c', mode: 'draft', mediaType: 'reel', mediaUrls: [`${prefix}reels/a.mp4`] }
  const old = parseCreatePost(base, prefix)
  assert.ok(old.ok)
  if (old.ok) assert.deepEqual([old.value.tiktok, old.value.alsoAccountIds], [null, []])
  const both = parseCreatePost({ ...base, tiktok: { privacy_level: 'SELF_ONLY' }, alsoAccountIds: ['22222222-2222-4222-8222-222222222222', base.accountId] }, prefix)
  assert.ok(both.ok)
  if (both.ok) assert.deepEqual(both.value.alsoAccountIds, ['22222222-2222-4222-8222-222222222222'])
  assert.equal(parseCreatePost({ ...base, alsoAccountIds: ['nope'] }, prefix).ok, false)
})

test('buildPostInfo: rejects videos longer than the creator max duration', () => {
  const c = { ...creator, max_video_post_duration_sec: 60 }
  assert.throws(() => buildPostInfo({ caption: 'x', options: { privacy_level: 'SELF_ONLY', video_duration_sec: 75 }, creator: c }), /duration_too_long/)
  assert.doesNotThrow(() => buildPostInfo({ caption: 'x', options: { privacy_level: 'SELF_ONLY', video_duration_sec: 60.3 }, creator: c }))
  assert.doesNotThrow(() => buildPostInfo({ caption: 'x', options: { privacy_level: 'SELF_ONLY' }, creator: c }))
})

test('parseTikTokOptions: keeps a positive video_duration_sec', () => {
  const r = parseTikTokOptions({ video_duration_sec: 12.5 })
  assert.equal(r.ok && r.value?.video_duration_sec, 12.5)
})

test('isTransientTikTokError: network, 429 and 5xx are transient; API rejections are not', () => {
  assert.equal(isTransientTikTokError(new TypeError('fetch failed')), true)
  assert.equal(isTransientTikTokError(new TikTokApiError('rate_limit_exceeded', 'slow down', 429)), true)
  assert.equal(isTransientTikTokError(new TikTokApiError('internal_error', 'oops', 503)), true)
  assert.equal(isTransientTikTokError(new TikTokApiError('access_token_invalid', 'bad', 401)), false)
})

// ---------- chunking (TikTok media transfer rules) ----------

function assertValidPlan(size: number) {
  const plan = chunkPlan(size)
  const ranges = chunkRanges(size, plan)
  const label = `size ${size}`
  assert.equal(ranges.length, plan.totalChunkCount, label)
  assert.ok(plan.totalChunkCount >= 1 && plan.totalChunkCount <= TIKTOK_MAX_CHUNKS, label)
  if (plan.totalChunkCount === 1) assert.equal(plan.chunkSize, size, `${label}: a single chunk has chunk_size == video_size`)
  // Contiguous, covering [0, size - 1] exactly.
  assert.equal(ranges[0].start, 0, label)
  assert.equal(ranges[ranges.length - 1].end, size - 1, label)
  for (let i = 1; i < ranges.length; i++) assert.equal(ranges[i].start, ranges[i - 1].end + 1, label)
  const lengths = ranges.map((r) => r.end - r.start + 1)
  assert.equal(lengths.reduce((a, b) => a + b, 0), size, label)
  lengths.slice(0, -1).forEach((len) => {
    assert.equal(len, plan.chunkSize, `${label}: non-final chunk == chunkSize`)
    assert.ok(len >= TIKTOK_MIN_CHUNK && len <= TIKTOK_MAX_CHUNK, `${label}: non-final chunk within 5–64 MB`)
  })
  const last = lengths[lengths.length - 1]
  assert.ok(last <= TIKTOK_MAX_FINAL_CHUNK, `${label}: final chunk <= 128 MB`)
  if (size >= TIKTOK_MIN_CHUNK && ranges.length > 1) assert.ok(last >= TIKTOK_MIN_CHUNK, `${label}: final chunk >= 5 MB`)
  // total_chunk_count == floor(video_size / chunk_size), as TikTok validates it.
  assert.equal(plan.totalChunkCount, Math.floor(size / plan.chunkSize), label)
  if (size > TIKTOK_MAX_CHUNK) assert.ok(plan.totalChunkCount > 1, `${label}: > 64 MB must be multi-chunk`)
  return plan
}

test('chunkPlan: the 17,373,605-byte production file is one chunk with chunk_size == video_size', () => {
  assert.deepEqual(chunkPlan(17_373_605), { chunkSize: 17_373_605, totalChunkCount: 1 })
  assert.deepEqual(chunkRanges(17_373_605, chunkPlan(17_373_605)), [{ start: 0, end: 17_373_604 }])
})

test('chunkPlan: sizes and boundaries around 5, 10, 17, 20, 64 and 70 MB respect TikTok limits', () => {
  const sizes = [
    1, 3 * MB, 5 * MB - 1, 5 * MB, 5 * MB + 1, 10 * MB - 1, 10 * MB, 10 * MB + 1, 17 * MB, 17_373_605, 20 * MB - 1, 20 * MB, 20 * MB + 1,
    25 * MB, 30 * MB - 1, 30 * MB, 64 * MB - 1, 64 * MB, 64 * MB + 1, 70 * MB, 128 * MB, 300 * MB, 1024 * MB, 4096 * MB,
  ]
  for (const size of sizes) assertValidPlan(size)
})

test('chunkPlan: single-chunk vs multi-chunk transitions', () => {
  assert.deepEqual(chunkPlan(5 * MB - 1), { chunkSize: 5 * MB - 1, totalChunkCount: 1 })
  assert.deepEqual(chunkPlan(5 * MB), { chunkSize: 5 * MB, totalChunkCount: 1 })
  assert.deepEqual(chunkPlan(10 * MB), { chunkSize: 10 * MB, totalChunkCount: 1 })
  assert.deepEqual(chunkPlan(10 * MB + 1), { chunkSize: 10 * MB + 1, totalChunkCount: 1 })
  assert.deepEqual(chunkPlan(20 * MB - 1), { chunkSize: 20 * MB - 1, totalChunkCount: 1 })
  assert.deepEqual(chunkPlan(20 * MB), { chunkSize: 10 * MB, totalChunkCount: 2 })
  assert.deepEqual(chunkPlan(64 * MB), { chunkSize: 10 * MB, totalChunkCount: 6 })
  assert.deepEqual(chunkPlan(70 * MB), { chunkSize: 10 * MB, totalChunkCount: 7 })
})

test('chunkPlan: invalid sizes and chunk sizes are rejected; huge files grow the chunk to stay within 1000 chunks', () => {
  assert.throws(() => chunkPlan(0))
  assert.throws(() => chunkPlan(-1))
  assert.throws(() => chunkPlan(Number.NaN))
  assert.throws(() => chunkPlan(100 * MB, 4 * MB))
  assert.throws(() => chunkPlan(100 * MB, 65 * MB))
  const huge = assertValidPlan(20_000 * MB)
  assert.ok(huge.totalChunkCount <= TIKTOK_MAX_CHUNKS)
  assert.throws(() => chunkPlan(100_000 * MB))
  // Custom large chunk size: a video over 64 MB is never a single chunk.
  const custom = chunkPlan(100 * MB, 64 * MB)
  assert.equal(custom.totalChunkCount, 2)
  assert.equal(custom.totalChunkCount, Math.floor((100 * MB) / custom.chunkSize))
})

// ---------- mode (draft / direct) ----------

test('parseTikTokOptions: mode draft/direct, case-sensitive, invalid → error; delivery markers cannot be set by clients', () => {
  assert.deepEqual(parseTikTokOptions({ mode: 'draft' }), { ok: true, value: { mode: 'draft' } })
  assert.deepEqual(parseTikTokOptions({ mode: 'direct', privacy_level: 'SELF_ONLY' }), { ok: true, value: { mode: 'direct', privacy_level: 'SELF_ONLY' } })
  assert.deepEqual(parseTikTokOptions({ privacy_level: 'SELF_ONLY' }), { ok: true, value: { privacy_level: 'SELF_ONLY' } })
  // Draft ignores post_info fields but does not reject them.
  assert.deepEqual(parseTikTokOptions({ mode: 'draft', privacy_level: 'PUBLIC_TO_EVERYONE', is_aigc: true }), {
    ok: true,
    value: { mode: 'draft', privacy_level: 'PUBLIC_TO_EVERYONE', is_aigc: true },
  })
  for (const bad of ['publish', 'DRAFT', 'inbox', 1, true]) {
    const r = parseTikTokOptions({ mode: bad })
    assert.equal(r.ok, false)
    if (!r.ok) assert.match(r.error, /tiktok\.mode must be one of draft, direct/)
  }
  assert.deepEqual(parseTikTokOptions({ mode: 'draft', delivery: 'inbox', inbox_sent_at: 'x' }), { ok: true, value: { mode: 'draft' } })
})

test('parseCreatePost: an invalid tiktok.mode is rejected (422 in the routes)', () => {
  const prefix = 'https://x.supabase.co/storage/v1/object/public/gaveho-social/'
  const base = { accountId: '11111111-1111-4111-8111-111111111111', caption: 'c', mode: 'draft', mediaType: 'reel', mediaUrls: [`${prefix}reels/a.mp4`] }
  const bad = parseCreatePost({ ...base, tiktok: { mode: 'nope' } }, prefix)
  assert.equal(bad.ok, false)
  const good = parseCreatePost({ ...base, tiktok: { mode: 'draft' } }, prefix)
  assert.ok(good.ok)
  if (good.ok) assert.equal(good.value.tiktok?.mode, 'draft')
})

test('defaultTikTokMode is draft unless TIKTOK_DEFAULT_MODE=direct', () => {
  delete process.env.TIKTOK_DEFAULT_MODE
  assert.equal(defaultTikTokMode(), 'draft')
  process.env.TIKTOK_DEFAULT_MODE = 'direct'
  assert.equal(defaultTikTokMode(), 'direct')
  process.env.TIKTOK_DEFAULT_MODE = ' Direct '
  assert.equal(defaultTikTokMode(), 'direct')
  process.env.TIKTOK_DEFAULT_MODE = 'draft'
  assert.equal(defaultTikTokMode(), 'draft')
  process.env.TIKTOK_DEFAULT_MODE = 'bogus'
  assert.equal(defaultTikTokMode(), 'draft')
})

test('resolveTikTokMode: stored mode wins; in-flight legacy rows resume as direct; inbox publish ids resume as draft', () => {
  delete process.env.TIKTOK_DEFAULT_MODE
  assert.equal(resolveTikTokMode({ mode: 'direct' }, 'v_inbox_url~v2.1'), 'direct')
  assert.equal(resolveTikTokMode({ mode: 'draft' }, 'v_pub_url~v2.1'), 'draft')
  assert.equal(resolveTikTokMode({}, 'v_pub_url~v2.1'), 'direct')
  assert.equal(resolveTikTokMode(null, 'v_inbox_file~v2.1'), 'draft')
  assert.equal(resolveTikTokMode(null, null), 'draft')
  process.env.TIKTOK_DEFAULT_MODE = 'direct'
  assert.equal(resolveTikTokMode({}, null), 'direct')
  assert.equal(resolveTikTokMode({ mode: 'draft' }, null), 'draft')
})

test('tiktokAgentFields: draft posts report tiktok_mode draft, delivery inbox and a note', () => {
  delete process.env.TIKTOK_DEFAULT_MODE
  const published = tiktokAgentFields({ mode: 'draft', delivery: 'inbox' }, 'published')
  assert.deepEqual(published, { tiktok_mode: 'draft', delivery: 'inbox', note: 'Open TikTok → inbox/notifications to finish posting.' })
  const publishing = tiktokAgentFields({ mode: 'draft' }, 'publishing')
  assert.equal(publishing.tiktok_mode, 'draft')
  assert.equal('delivery' in publishing && publishing.delivery, 'inbox')
  assert.deepEqual(tiktokAgentFields({ mode: 'draft' }, 'failed'), { tiktok_mode: 'draft' })
  assert.deepEqual(tiktokAgentFields({ mode: 'direct' }, 'published'), { tiktok_mode: 'direct' })
  // Rows created before the mode existed were Direct Posts.
  assert.deepEqual(tiktokAgentFields({ privacy_level: 'SELF_ONLY' }, 'published'), { tiktok_mode: 'direct' })
})

// ---------- inbox init (mocked fetch) ----------

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown }

function mockFetch(handler: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof init?.body === 'string' ? init.body : null
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: raw ? JSON.parse(raw) : init?.body ?? null,
    }
    calls.push(call)
    return handler(call)
  }) as typeof fetch
  return calls
}

const ok = (data: object) => new Response(JSON.stringify({ data, error: { code: 'ok', message: '' } }), { status: 200 })
const apiError = (status: number, code: string) => new Response(JSON.stringify({ error: { code, message: code, log_id: 'L1' } }), { status })

const INBOX_URL = 'https://open.tiktokapis.com/v2/post/publish/inbox/video/init/'
const DIRECT_URL = 'https://open.tiktokapis.com/v2/post/publish/video/init/'
const VIDEO_URL = 'https://example.supabase.co/storage/v1/object/public/gaveho-social/reels/a.mp4'

test('initVideoPost (draft, PULL_FROM_URL): inbox endpoint, no post_info', async () => {
  delete process.env.TIKTOK_UPLOAD_MODE
  const calls = mockFetch(() => ok({ publish_id: 'v_inbox_url~v2.1' }))
  const r = await initVideoPost({ token: 'tok', videoUrl: VIDEO_URL, mode: 'draft', postInfo: { title: 'ignored', privacy_level: 'SELF_ONLY' } })
  assert.deepEqual(r, { publishId: 'v_inbox_url~v2.1', transfer: 'PULL_FROM_URL' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, INBOX_URL)
  assert.equal(calls[0].method, 'POST')
  assert.deepEqual(calls[0].body, { source_info: { source: 'PULL_FROM_URL', video_url: VIDEO_URL } })
  assert.equal('post_info' in (calls[0].body as object), false)
})

test('initVideoPost (direct): keeps the Direct Post endpoint and post_info', async () => {
  delete process.env.TIKTOK_UPLOAD_MODE
  const calls = mockFetch(() => ok({ publish_id: 'v_pub_url~v2.1' }))
  await initVideoPost({ token: 'tok', videoUrl: VIDEO_URL, mode: 'direct', postInfo: { title: 'hola', privacy_level: 'SELF_ONLY' } })
  assert.equal(calls[0].url, DIRECT_URL)
  assert.deepEqual(calls[0].body, { post_info: { title: 'hola', privacy_level: 'SELF_ONLY' }, source_info: { source: 'PULL_FROM_URL', video_url: VIDEO_URL } })
})

function fileUploadHandler(size: number, init: (call: Call) => Response) {
  return (call: Call) => {
    if (call.url === VIDEO_URL && call.method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-length': String(size), 'content-type': 'video/mp4' } })
    if (call.url === VIDEO_URL) {
      const m = /bytes=(\d+)-(\d+)/.exec(call.headers.Range)
      assert.ok(m)
      return new Response(new Uint8Array(Number(m[2]) - Number(m[1]) + 1), { status: 206 })
    }
    if (call.url.startsWith('https://open-upload.tiktokapis.com/')) {
      const end = Number(/bytes \d+-(\d+)\//.exec(call.headers['Content-Range'])?.[1])
      return new Response(null, { status: end === size - 1 ? 201 : 206 })
    }
    return init(call)
  }
}

test('initVideoPost (draft): url_ownership_unverified falls back to FILE_UPLOAD on the inbox endpoint with chunk_size == video_size', async () => {
  delete process.env.TIKTOK_UPLOAD_MODE
  const size = 17_373_605
  let inits = 0
  const calls = mockFetch(
    fileUploadHandler(size, (call) => {
      assert.equal(call.url, INBOX_URL)
      return ++inits === 1 ? apiError(403, 'url_ownership_unverified') : ok({ publish_id: 'v_inbox_file~v2.9', upload_url: 'https://open-upload.tiktokapis.com/video/?upload_id=1' })
    })
  )
  const r = await initVideoPost({ token: 'tok', videoUrl: VIDEO_URL, mode: 'draft' })
  assert.deepEqual(r, { publishId: 'v_inbox_file~v2.9', transfer: 'FILE_UPLOAD' })
  const inboxCalls = calls.filter((c) => c.url === INBOX_URL)
  assert.equal(inboxCalls.length, 2)
  assert.deepEqual(inboxCalls[0].body, { source_info: { source: 'PULL_FROM_URL', video_url: VIDEO_URL } })
  assert.deepEqual(inboxCalls[1].body, { source_info: { source: 'FILE_UPLOAD', video_size: size, chunk_size: size, total_chunk_count: 1 } })
  assert.equal(calls.some((c) => c.url === DIRECT_URL), false)
  const puts = calls.filter((c) => c.method === 'PUT')
  assert.equal(puts.length, 1)
  assert.equal(puts[0].headers['Content-Range'], `bytes 0-${size - 1}/${size}`)
  assert.equal(puts[0].headers['Content-Length'], String(size))
})

test('initVideoPost (draft, TIKTOK_UPLOAD_MODE=file): uploads in 10 MiB chunks, last chunk absorbs the remainder', async () => {
  process.env.TIKTOK_UPLOAD_MODE = 'file'
  const size = 25 * MB
  const calls = mockFetch(fileUploadHandler(size, () => ok({ publish_id: 'v_inbox_file~v2.5', upload_url: 'https://open-upload.tiktokapis.com/video/?upload_id=2' })))
  await initVideoPost({ token: 'tok', videoUrl: VIDEO_URL, mode: 'draft' })
  const init = calls.find((c) => c.url === INBOX_URL)
  assert.deepEqual(init?.body, { source_info: { source: 'FILE_UPLOAD', video_size: size, chunk_size: 10 * MB, total_chunk_count: 2 } })
  assert.deepEqual(
    calls.filter((c) => c.method === 'PUT').map((c) => c.headers['Content-Range']),
    [`bytes 0-${10 * MB - 1}/${size}`, `bytes ${10 * MB}-${size - 1}/${size}`]
  )
})

test('initVideoPost: other TikTok errors are not swallowed by the fallback, and TIKTOK_UPLOAD_MODE=pull never falls back', async () => {
  delete process.env.TIKTOK_UPLOAD_MODE
  mockFetch(() => apiError(403, 'spam_risk_too_many_pending_share'))
  await assert.rejects(initVideoPost({ token: 'tok', videoUrl: VIDEO_URL, mode: 'draft' }), /spam_risk_too_many_pending_share/)
  process.env.TIKTOK_UPLOAD_MODE = 'pull'
  const calls = mockFetch(() => apiError(403, 'url_ownership_unverified'))
  await assert.rejects(initVideoPost({ token: 'tok', videoUrl: VIDEO_URL, mode: 'draft' }), /url_ownership_unverified/)
  assert.equal(calls.length, 1)
})

// ---------- status mapping ----------

test('classifyPublishStatus: inbox uploads finish at SEND_TO_USER_INBOX; direct posts only at PUBLISH_COMPLETE', () => {
  assert.equal(classifyPublishStatus('SEND_TO_USER_INBOX', 'draft'), 'complete')
  assert.equal(classifyPublishStatus('PUBLISH_COMPLETE', 'draft'), 'complete')
  assert.equal(classifyPublishStatus('FAILED', 'draft'), 'failed')
  for (const s of ['PROCESSING_DOWNLOAD', 'PROCESSING_UPLOAD', 'UNKNOWN']) assert.equal(classifyPublishStatus(s, 'draft'), 'pending')
  assert.equal(classifyPublishStatus('SEND_TO_USER_INBOX', 'direct'), 'pending')
  assert.equal(classifyPublishStatus('PUBLISH_COMPLETE', 'direct'), 'complete')
  assert.equal(classifyPublishStatus('FAILED', 'direct'), 'failed')
  assert.equal(classifyPublishStatus('PROCESSING_UPLOAD', 'direct'), 'pending')
})

const statusFetch = (data: object) => mockFetch(() => ok(data))

test('waitForTikTokPublish (draft): SEND_TO_USER_INBOX completes with no post id', async () => {
  const calls = statusFetch({ status: 'SEND_TO_USER_INBOX', publicaly_available_post_id: [] })
  const r = await waitForTikTokPublish('tok', 'v_inbox_url~v2.1', 0, 1, 'draft')
  assert.deepEqual(r, { state: 'complete', postIds: [], status: 'SEND_TO_USER_INBOX' })
  assert.equal(calls[0].url, 'https://open.tiktokapis.com/v2/post/publish/status/fetch/')
  assert.deepEqual(calls[0].body, { publish_id: 'v_inbox_url~v2.1' })
})

test('waitForTikTokPublish (draft): processing statuses stay in progress so the cron resumes later', async () => {
  for (const status of ['PROCESSING_DOWNLOAD', 'PROCESSING_UPLOAD']) {
    statusFetch({ status })
    assert.deepEqual(await waitForTikTokPublish('tok', 'v_inbox_url~v2.1', 0, 1, 'draft'), { state: 'in_progress', postIds: [] })
  }
})

test('waitForTikTokPublish (draft): FAILED throws with the fail_reason; transient errors stay in progress', async () => {
  statusFetch({ status: 'FAILED', fail_reason: 'file_format_check_failed' })
  await assert.rejects(waitForTikTokPublish('tok', 'v_inbox_url~v2.1', 0, 1, 'draft'), (e: unknown) => e instanceof TikTokApiError && e.code === 'file_format_check_failed')
  mockFetch(() => apiError(429, 'rate_limit_exceeded'))
  assert.deepEqual(await waitForTikTokPublish('tok', 'v_inbox_url~v2.1', 0, 1, 'draft'), { state: 'in_progress', postIds: [] })
})

test('waitForTikTokPublish (direct): SEND_TO_USER_INBOX is not success; PUBLISH_COMPLETE returns the post id', async () => {
  statusFetch({ status: 'SEND_TO_USER_INBOX' })
  assert.deepEqual(await waitForTikTokPublish('tok', 'v_pub_url~v2.1', 0, 1), { state: 'in_progress', postIds: [] })
  statusFetch({ status: 'PUBLISH_COMPLETE', publicaly_available_post_id: [7123] })
  assert.deepEqual(await waitForTikTokPublish('tok', 'v_pub_url~v2.1', 0, 1, 'direct'), { state: 'complete', postIds: ['7123'], status: 'PUBLISH_COMPLETE' })
})
