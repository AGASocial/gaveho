import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  YOUTUBE_AUDIT_NOTE,
  YOUTUBE_CHUNK_MULTIPLE,
  YOUTUBE_CHUNK_SIZE,
  YOUTUBE_CHUNK_RESERVE_MS,
  YOUTUBE_MAX_PUBLISH_ATTEMPTS,
  YOUTUBE_MAX_STALL_CLAIMS,
  YOUTUBE_MIN_START_BUDGET_MS,
  YOUTUBE_RETRY_DELAYS_MS,
  YOUTUBE_STATE_COOKIE,
  YOUTUBE_UPLOAD_BUDGET_MS,
  YouTubeApiError,
  assertYouTubeSourceVideoUrl,
  assertYouTubeUploadSessionUri,
  buildYouTubeAuthorizeUrl,
  initResumableUpload,
  isTransientYouTubeError,
  isYouTubeAuthError,
  isYouTubeQuotaError,
  parseYouTubeOptions,
  queryUploadOffset,
  refreshYouTubeAccessToken,
  resolveYouTubeDescription,
  resolveYouTubeTitle,
  streamResumableUpload,
  uploadResumableChunk,
  youtubeAgentFields,
  youtubeConfig,
  youtubePermalink,
  youtubeResumeOnTransientError,
} from './youtube'
import {
  CADENZA_AGENT_KEY_PREFIX,
  GAVEHO_AGENT_KEY_NAME,
  GAVEHO_AGENT_KEY_PREFIX,
  YOUTUBE_FRESH_CLAIM_RESET,
  YOUTUBE_SESSION_CLEAR,
  YouTubeUploadCompletedFinalizeError,
  appendAccountIfMissing,
  assertYouTubeAttemptCeiling,
  assertYouTubeStallCeiling,
  isYouTubeAccessTokenFresh,
  isYouTubeUploadCompletedFinalizeError,
  nextYouTubeStallCount,
  nextYouTubeStallCountAfterInvocation,
  resolveYouTubeTransientResumeProgress,
  rethrowYouTubeRefreshFailure,
  selectGavehoAgentKeyForYouTubeGrant,
  shouldClearYouTubeSessionOnPublishFailure,
  youtubeFinalizeDbFailureResult,
  youtubeTokenColumns,
} from './youtube-store'
import { parseCreatePost } from './validation'
import { assertPublicHttpsUrl, SafeFetchError } from './safe-fetch'
import { displayMediaType } from './rendimiento-shared'

const realFetch = globalThis.fetch
const savedEnv = {
  id: process.env.GOOGLE_YOUTUBE_CLIENT_ID,
  secret: process.env.GOOGLE_YOUTUBE_CLIENT_SECRET,
  site: process.env.NEXT_PUBLIC_SITE_URL,
}
afterEach(() => {
  globalThis.fetch = realFetch
  for (const [key, v] of [
    ['GOOGLE_YOUTUBE_CLIENT_ID', savedEnv.id],
    ['GOOGLE_YOUTUBE_CLIENT_SECRET', savedEnv.secret],
    ['NEXT_PUBLIC_SITE_URL', savedEnv.site],
  ] as const) {
    if (v === undefined) delete process.env[key]
    else process.env[key] = v
  }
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

test('youtubeConfig: missing env is not configured; redirect defaults to www in production site', () => {
  delete process.env.GOOGLE_YOUTUBE_CLIENT_ID
  delete process.env.GOOGLE_YOUTUBE_CLIENT_SECRET
  delete process.env.NEXT_PUBLIC_SITE_URL
  assert.equal(youtubeConfig().configured, false)
  process.env.GOOGLE_YOUTUBE_CLIENT_ID = 'cid'
  process.env.GOOGLE_YOUTUBE_CLIENT_SECRET = 'sec'
  process.env.NEXT_PUBLIC_SITE_URL = 'https://www.gaveho.com'
  const c = youtubeConfig()
  assert.equal(c.configured, true)
  assert.equal(c.redirectUri, 'https://www.gaveho.com/api/admin/youtube/callback')
  assert.equal(c.site, 'https://www.gaveho.com')
})

test('authorize URL carries scopes, offline access, consent, state and CSRF cookie name is stable', () => {
  const url = new URL(
    buildYouTubeAuthorizeUrl({
      clientId: 'cid',
      redirectUri: 'https://www.gaveho.com/api/admin/youtube/callback',
      state: 's1',
    }),
  )
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth')
  assert.match(url.searchParams.get('scope') ?? '', /youtube\.upload/)
  assert.match(url.searchParams.get('scope') ?? '', /youtube\.readonly/)
  assert.equal(url.searchParams.get('access_type'), 'offline')
  assert.equal(url.searchParams.get('prompt'), 'consent')
  assert.equal(url.searchParams.get('include_granted_scopes'), 'false')
  assert.equal(url.searchParams.get('state'), 's1')
  assert.equal(YOUTUBE_STATE_COOKIE, 'gaveho_youtube_oauth_state')
})

test('parseYouTubeOptions: lengths, < >, privacy, tags join length, title from caption', () => {
  assert.deepEqual(parseYouTubeOptions(null), { ok: true, value: null })
  const good = parseYouTubeOptions(
    { title: 'Tutorial', privacyStatus: 'unlisted', tags: ['a', 'b'], madeForKids: false },
    'caption',
  )
  assert.ok(good.ok)
  if (good.ok) {
    assert.equal(good.value?.title, 'Tutorial')
    assert.equal(good.value?.privacyStatus, 'unlisted')
    assert.deepEqual(good.value?.tags, ['a', 'b'])
  }
  assert.equal(parseYouTubeOptions({ title: 'bad <title>' }).ok, false)
  assert.equal(parseYouTubeOptions({ description: 'x\u0001y' }).ok, false)
  assert.equal(parseYouTubeOptions({ privacyStatus: 'friends' }).ok, false)
  assert.equal(parseYouTubeOptions({ tags: ['x'.repeat(501)] }).ok, false)
  // Comma-joined length: two 250-char tags → 250+1+250 = 501 > 500
  assert.equal(parseYouTubeOptions({ tags: ['a'.repeat(250), 'b'.repeat(250)] }).ok, false)
  assert.equal(parseYouTubeOptions({ tags: ['a'.repeat(249), 'b'.repeat(250)] }).ok, true)
  const fromCaption = parseYouTubeOptions({}, 'Primera línea\nresto')
  assert.ok(fromCaption.ok)
  if (fromCaption.ok) assert.equal(fromCaption.value?.title, 'Primera línea')
})

test('parseYouTubeOptions: thumbnailUrl uses public-https policy', () => {
  assert.equal(parseYouTubeOptions({ title: 't', thumbnailUrl: 'http://example.com/t.jpg' }).ok, false)
  assert.equal(parseYouTubeOptions({ title: 't', thumbnailUrl: 'https://localhost/t.jpg' }).ok, false)
  assert.equal(parseYouTubeOptions({ title: 't', thumbnailUrl: 'https://127.0.0.1/t.jpg' }).ok, false)
  const ok = parseYouTubeOptions({ title: 't', thumbnailUrl: 'https://cdn.example.com/thumb.jpg' })
  assert.ok(ok.ok)
  if (ok.ok) assert.equal(ok.value?.thumbnailUrl, 'https://cdn.example.com/thumb.jpg')
})

test('assertPublicHttpsUrl rejects private hosts', () => {
  assert.throws(() => assertPublicHttpsUrl('https://169.254.169.254/latest'), SafeFetchError)
  assert.equal(assertPublicHttpsUrl('https://storage.googleapis.com/x.jpg'), 'https://storage.googleapis.com/x.jpg')
})

test('parseCreatePost keeps youtube options and rejects bad youtube.title', () => {
  const prefix = 'https://x.supabase.co/storage/v1/object/public/gaveho-social/'
  const base = {
    accountId: '11111111-1111-4111-8111-111111111111',
    caption: 'Mi tutorial',
    mode: 'draft',
    mediaType: 'reel',
    mediaUrls: [`${prefix}reels/a.mp4`],
  }
  const old = parseCreatePost(base, prefix)
  assert.ok(old.ok)
  if (old.ok) assert.equal(old.value.youtube, null)
  const withYt = parseCreatePost({ ...base, youtube: { title: 'Hola', privacyStatus: 'private' } }, prefix)
  assert.ok(withYt.ok)
  if (withYt.ok) assert.equal(withYt.value.youtube?.title, 'Hola')
  assert.equal(parseCreatePost({ ...base, youtube: { title: 'bad >' } }, prefix).ok, false)
})

test('resolveYouTubeTitle / description sanitize caption fallback', () => {
  assert.equal(resolveYouTubeTitle({ title: 'T' }, 'c'), 'T')
  assert.equal(resolveYouTubeTitle(null, 'Linea uno\ndos'), 'Linea uno')
  assert.equal(resolveYouTubeDescription({ description: 'Desc' }, 'cap'), 'Desc')
  assert.equal(resolveYouTubeDescription(null, '  Caption body  '), 'Caption body')
  assert.equal(resolveYouTubeDescription(null, ''), '')
  assert.throws(() => resolveYouTubeDescription(null, 'bad <caption>'), /must not contain/)
  const fields = youtubeAgentFields({ privacyStatus: 'public' }, 'published')
  assert.equal(fields.note, YOUTUBE_AUDIT_NOTE)
  assert.equal(fields.youtube_privacy, 'public')
  assert.equal(youtubePermalink('abc'), 'https://www.youtube.com/watch?v=abc')
})

test('refreshYouTubeAccessToken: invalid_grant is retryable:false', async () => {
  process.env.GOOGLE_YOUTUBE_CLIENT_ID = 'cid'
  process.env.GOOGLE_YOUTUBE_CLIENT_SECRET = 'sec'
  mockFetch(() => new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'revoked' }), { status: 400 }))
  await assert.rejects(
    refreshYouTubeAccessToken('rt'),
    (e: unknown) => e instanceof YouTubeApiError && e.code === 'invalid_grant' && e.retryable === false,
  )
})

test('Alto1: queryUploadOffset returns parsed video on 200/201; fails clearly without id', async () => {
  const session = 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=done'
  mockFetch((call) => {
    if (call.url === session && call.method === 'PUT') {
      return new Response(JSON.stringify({ id: 'vidComplete', status: { privacyStatus: 'private' } }), { status: 200 })
    }
    return new Response('unexpected', { status: 500 })
  })
  const done = await queryUploadOffset(session, 1_000_000, 'tok')
  assert.equal(done.status, 'complete')
  if (done.status === 'complete') {
    assert.equal(done.videoId, 'vidComplete')
    assert.equal(done.privacyStatus, 'private')
  }

  mockFetch(() => new Response(JSON.stringify({ status: { privacyStatus: 'private' } }), { status: 201 }))
  await assert.rejects(
    queryUploadOffset(session, 100, 'tok'),
    (e: unknown) =>
      e instanceof YouTubeApiError &&
      e.code === 'complete_without_id' &&
      /no se pudo leer el id/i.test(e.message),
  )
})

test('Alto1: queryUploadOffset incomplete 308 returns bytes; 404/410 → session_expired', async () => {
  const session = 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=mid'
  const calls = mockFetch(() => new Response(null, { status: 308, headers: { range: 'bytes=0-1023' } }))
  const mid = await queryUploadOffset(session, 5000, 'tok')
  assert.equal(mid.status, 'incomplete')
  if (mid.status === 'incomplete') assert.equal(mid.bytesUploaded, 1024)
  assert.equal(calls[0]?.redirect, 'manual')

  mockFetch(() => new Response(JSON.stringify({ error: { message: 'gone' } }), { status: 410 }))
  await assert.rejects(
    queryUploadOffset(session, 5000, 'tok'),
    (e: unknown) => e instanceof YouTubeApiError && e.code === 'session_expired',
  )
})

test('initResumableUpload + streamResumableUpload chunk loop (mock fetch)', async () => {
  process.env.GOOGLE_YOUTUBE_CLIENT_ID = 'cid'
  process.env.GOOGLE_YOUTUBE_CLIENT_SECRET = 'sec'
  const session = 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=1'
  const size = YOUTUBE_CHUNK_SIZE + 1000
  let putCount = 0
  mockFetch((call) => {
    if (call.url.includes('uploadType=resumable')) {
      return new Response(null, { status: 200, headers: { location: session } })
    }
    if (call.url === session && call.method === 'PUT') {
      putCount++
      const range = call.headers['content-range'] ?? ''
      if (range.includes('*/')) {
        return new Response(null, { status: 308, headers: { range: 'bytes=0-0' } })
      }
      if (range.endsWith(`/${size}`) && range.includes(`${size - 1}/`)) {
        return new Response(JSON.stringify({ id: 'vid1', status: { privacyStatus: 'private' } }), { status: 200 })
      }
      return new Response(null, { status: 308, headers: { range: `bytes=0-${YOUTUBE_CHUNK_SIZE - 1}` } })
    }
    return new Response('unexpected', { status: 500 })
  })

  const uri = await initResumableUpload({
    accessToken: 'tok',
    title: 't',
    description: 'd',
    tags: [],
    privacyStatus: 'private',
    categoryId: '28',
    madeForKids: false,
    contentLength: size,
  })
  assert.equal(uri, session)

  const offset = await queryUploadOffset(session, size, 'tok')
  assert.equal(offset.status, 'incomplete')
  if (offset.status === 'incomplete') assert.equal(offset.bytesUploaded, 1)

  const chunks: Uint8Array[] = []
  const result = await streamResumableUpload({
    sessionUri: session,
    accessToken: 'tok',
    videoUrl: 'https://example.com/v.mp4',
    totalBytes: size,
    startOffset: 0,
    budgetMs: 60_000,
    fetchRange: async (start, end) => {
      const buf = new Uint8Array(end - start + 1)
      chunks.push(buf)
      return buf
    },
  })
  assert.equal(result.done, true)
  if (result.done) assert.equal(result.videoId, 'vid1')
  assert.ok(chunks.length >= 2)
  assert.equal(YOUTUBE_CHUNK_SIZE % YOUTUBE_CHUNK_MULTIPLE, 0)
  assert.ok(putCount >= 2)
})

test('quotaExceeded is retryable:false and not transient', () => {
  const q = new YouTubeApiError('quotaExceeded', 'Cuota', 403, false)
  const a = new YouTubeApiError('invalid_grant', 'revoked', 401, false)
  assert.equal(isYouTubeQuotaError(q), true)
  assert.equal(isYouTubeAuthError(a), true)
  assert.equal(isYouTubeAuthError(q), false)
  assert.equal(q.retryable, false)
  assert.equal(a.retryable, false)
  assert.equal(isTransientYouTubeError(q), false)
  assert.equal(isTransientYouTubeError(new YouTubeApiError('server', 'x', 503, true)), true)
})

test('Alto: isTransientYouTubeError covers 408/429/5xx + network; not quota or auth', () => {
  for (const status of [408, 429, 500, 502, 503, 504]) {
    assert.equal(
      isTransientYouTubeError(new YouTubeApiError('tmp', 'x', status, false)),
      true,
      `status ${status} should be transient`,
    )
  }
  assert.equal(isTransientYouTubeError(new TypeError('fetch failed')), true)
  assert.equal(
    isTransientYouTubeError(Object.assign(new Error('aborted'), { name: 'AbortError' })),
    true,
  )
  assert.equal(
    isTransientYouTubeError(Object.assign(new Error('timed out'), { name: 'TimeoutError' })),
    true,
  )
  assert.equal(
    isTransientYouTubeError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })),
    true,
  )
  assert.equal(
    isTransientYouTubeError(Object.assign(new Error('reset'), { code: 'ECONNRESET' })),
    true,
  )
  // Nested undici cause under a generic Error message.
  assert.equal(
    isTransientYouTubeError(
      Object.assign(new Error('fetch failed'), {
        cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      }),
    ),
    true,
  )
  // Unknown programming errors must fail the post (not resume forever).
  assert.equal(isTransientYouTubeError(new Error('network timeout')), false)
  assert.equal(isTransientYouTubeError(new Error('bug in finalize')), false)
  assert.equal(isTransientYouTubeError(new RangeError('index')), false)
  assert.equal(isTransientYouTubeError('string boom'), false)
  assert.equal(isTransientYouTubeError(new YouTubeApiError('quotaExceeded', 'Cuota', 403, false)), false)
  assert.equal(isTransientYouTubeError(new YouTubeApiError('invalid_grant', 'revoked', 401, false)), false)
  assert.equal(isTransientYouTubeError(new YouTubeApiError('badRequest', 'nope', 400, false)), false)
  assert.equal(isTransientYouTubeError(new YouTubeApiError('session_expired', 'gone', 410, false)), false)
})

test('Alto: youtubeResumeOnTransientError keeps session for cron; non-transient returns null', () => {
  const session = 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=r'
  const mid = youtubeResumeOnTransientError(new YouTubeApiError('backend', 'x', 503), session, 12_345)
  assert.deepEqual(mid, { state: 'in_progress', bytesUploaded: 12_345, sessionUri: session })
  assert.deepEqual(
    youtubeResumeOnTransientError(new TypeError('fetch failed'), session, 100),
    { state: 'in_progress', bytesUploaded: 100, sessionUri: session },
  )
  // Programming errors with a session must NOT resume.
  assert.equal(youtubeResumeOnTransientError(new Error('unexpected null'), session, 50), null)
  // No session yet → fail (do not invent a resume; outer path marks failed).
  assert.equal(youtubeResumeOnTransientError(new YouTubeApiError('backend', 'x', 503), null, 0), null)
  assert.equal(youtubeResumeOnTransientError(new TypeError('fetch failed'), null, 0), null)
  // Auth / quota / permanent client errors → fail (store clears session).
  assert.equal(
    youtubeResumeOnTransientError(new YouTubeApiError('invalid_grant', 'revoked', 401), session, 50),
    null,
  )
  assert.equal(
    youtubeResumeOnTransientError(new YouTubeApiError('quotaExceeded', 'Cuota', 403, false), session, 50),
    null,
  )
  assert.equal(
    youtubeResumeOnTransientError(new YouTubeApiError('badRequest', 'nope', 400), session, 50),
    null,
  )
})

test('Alto: transient resume increments stall; Math.max bytes; fails at stall ceiling', () => {
  // queryUploadOffset / mid-stream transient with no byte advance → stall++
  assert.deepEqual(
    resolveYouTubeTransientResumeProgress({
      prevBytes: 1000,
      localBytes: 1000,
      persistedBytes: 1000,
      stallCount: 0,
    }),
    { bytesUploaded: 1000, stallCount: 1 },
  )
  assert.deepEqual(
    resolveYouTubeTransientResumeProgress({
      prevBytes: 1000,
      localBytes: 1000,
      persistedBytes: 1000,
      stallCount: 1,
    }),
    { bytesUploaded: 1000, stallCount: 2 },
  )
  // Still under ceiling after a few no-progress claims.
  assert.deepEqual(
    resolveYouTubeTransientResumeProgress({
      prevBytes: 1000,
      localBytes: 1000,
      persistedBytes: 1000,
      stallCount: 2,
    }),
    { bytesUploaded: 1000, stallCount: 3 },
  )
  // Fifth consecutive no-progress claim → stalled_upload (do not return in_progress forever).
  assert.throws(
    () =>
      resolveYouTubeTransientResumeProgress({
        prevBytes: 1000,
        localBytes: 1000,
        persistedBytes: 1000,
        stallCount: 4,
      }),
    (e: unknown) =>
      e instanceof YouTubeApiError &&
      e.code === 'stalled_upload' &&
      /no avanzó/i.test(e.message) &&
      e.message.includes(String(YOUTUBE_MAX_STALL_CLAIMS)),
  )
  // Mid-stream: local lagging behind persisted onProgress must not regress bytes.
  assert.deepEqual(
    resolveYouTubeTransientResumeProgress({
      prevBytes: 500,
      localBytes: 500,
      persistedBytes: 2500,
      stallCount: 1,
    }),
    { bytesUploaded: 2500, stallCount: 0 },
  )
  // Bytes advanced this claim → reset stall even if local was below persisted.
  assert.deepEqual(
    resolveYouTubeTransientResumeProgress({
      prevBytes: 100,
      localBytes: 800,
      persistedBytes: 400,
      stallCount: 2,
    }),
    { bytesUploaded: 800, stallCount: 0 },
  )
})

test('Medio: assertYouTubeSourceVideoUrl requires public https under gaveho-social prefix', () => {
  const prev = process.env.NEXT_PUBLIC_SUPABASE_URL
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://xyz.supabase.co'
  try {
    const ok = 'https://xyz.supabase.co/storage/v1/object/public/gaveho-social/reels/a.mp4'
    assert.equal(assertYouTubeSourceVideoUrl(ok), ok)
    assert.throws(() => assertYouTubeSourceVideoUrl('http://xyz.supabase.co/storage/v1/object/public/gaveho-social/a.mp4'), SafeFetchError)
    assert.throws(() => assertYouTubeSourceVideoUrl('https://localhost/x.mp4'), SafeFetchError)
    assert.throws(
      () => assertYouTubeSourceVideoUrl('https://evil.example.com/gaveho-social/a.mp4'),
      SafeFetchError,
    )
    assert.throws(
      () => assertYouTubeSourceVideoUrl('https://xyz.supabase.co/storage/v1/object/public/other-bucket/a.mp4'),
      SafeFetchError,
    )
  } finally {
    if (prev === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL
    else process.env.NEXT_PUBLIC_SUPABASE_URL = prev
  }
})

test('Alto2: auto-grant selection is prefix-exact only; never Cadenza; name-only ignored', () => {
  const accountId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const cadenza = {
    id: 'cadenza',
    name: 'Cadenza',
    key_prefix: CADENZA_AGENT_KEY_PREFIX,
    allowed_account_ids: [] as string[],
  }
  const gaveho = {
    id: 'gaveho',
    name: GAVEHO_AGENT_KEY_NAME,
    key_prefix: GAVEHO_AGENT_KEY_PREFIX,
    allowed_account_ids: ['11111111-1111-4111-8111-111111111111'],
  }
  assert.equal(GAVEHO_AGENT_KEY_PREFIX, 'gsk_1egJQsdK')
  assert.equal(CADENZA_AGENT_KEY_PREFIX, 'gsk_yWgxPEHj')
  assert.equal(selectGavehoAgentKeyForYouTubeGrant([cadenza]), null)
  assert.equal(selectGavehoAgentKeyForYouTubeGrant([]), null)
  assert.equal(selectGavehoAgentKeyForYouTubeGrant([cadenza, gaveho])?.id, 'gaveho')
  // Spoofed name with Cadenza prefix must still be rejected.
  assert.equal(
    selectGavehoAgentKeyForYouTubeGrant([
      { id: 'spoof', name: GAVEHO_AGENT_KEY_NAME, key_prefix: CADENZA_AGENT_KEY_PREFIX, allowed_account_ids: [] },
    ]),
    null,
  )
  // Name-only match (wrong prefix) must NOT grant.
  assert.equal(
    selectGavehoAgentKeyForYouTubeGrant([
      { id: 'name-only', name: GAVEHO_AGENT_KEY_NAME, key_prefix: 'gsk_OTHER', allowed_account_ids: [] },
    ]),
    null,
  )
  const { next, changed } = appendAccountIfMissing(gaveho.allowed_account_ids, accountId)
  assert.equal(changed, true)
  assert.deepEqual(next, ['11111111-1111-4111-8111-111111111111', accountId])
  assert.equal(appendAccountIfMissing(next, accountId).changed, false)
  assert.deepEqual(cadenza.allowed_account_ids, [])
})

test('Alto3: terminal failure clears YouTube session fields for a fresh retry', () => {
  assert.equal(YOUTUBE_SESSION_CLEAR.youtube_upload_session_uri, null)
  assert.equal(YOUTUBE_SESSION_CLEAR.youtube_bytes_uploaded, null)
  assert.equal(YOUTUBE_SESSION_CLEAR.youtube_upload_stall_count, 0)
})

test('Alto: attempt ceiling skipped for session resumes; fresh claim resets attempts', () => {
  assert.equal(YOUTUBE_MAX_PUBLISH_ATTEMPTS, 30)
  assert.equal(YOUTUBE_MAX_STALL_CLAIMS, 5)
  assert.equal(YOUTUBE_UPLOAD_BUDGET_MS, 200_000)
  assert.equal(YOUTUBE_CHUNK_RESERVE_MS, 40_000)
  assert.equal(YOUTUBE_MIN_START_BUDGET_MS, 45_000)
  assert.deepEqual([...YOUTUBE_RETRY_DELAYS_MS], [500, 1_500, 4_000])
  // attempts = delays.length + 1 (four tries, three sleeps).
  assert.equal(YOUTUBE_RETRY_DELAYS_MS.length + 1, 4)
  assert.doesNotThrow(() => assertYouTubeAttemptCeiling(30))
  assert.throws(
    () => assertYouTubeAttemptCeiling(31),
    (e: unknown) => e instanceof YouTubeApiError && e.code === 'attempt_ceiling' && /límite de intentos/i.test(e.message),
  )
  // Cron increments publish_attempts on every resume; ceiling must not kill progressing uploads.
  assert.doesNotThrow(() => assertYouTubeAttemptCeiling(999, { hasUploadSession: true }))
  assert.throws(
    () => assertYouTubeAttemptCeiling(31, { hasUploadSession: false }),
    (e: unknown) => e instanceof YouTubeApiError && e.code === 'attempt_ceiling',
  )
  assert.equal(YOUTUBE_FRESH_CLAIM_RESET.publish_attempts, 1)
  assert.equal(YOUTUBE_FRESH_CLAIM_RESET.youtube_upload_session_uri, null)
  assert.equal(YOUTUBE_FRESH_CLAIM_RESET.youtube_bytes_uploaded, null)
  assert.equal(YOUTUBE_FRESH_CLAIM_RESET.youtube_upload_stall_count, 0)
  assert.equal(nextYouTubeStallCount(100, 200, 2), 0)
  assert.equal(nextYouTubeStallCount(100, 100, 0), 1)
  assert.equal(nextYouTubeStallCount(100, 50, 1), 2)
  // Budget-only zero-chunk invocation must not bump stall.
  assert.equal(
    nextYouTubeStallCountAfterInvocation({
      prevBytes: 100,
      bytesUploaded: 100,
      stallCount: 2,
      chunksSent: 0,
    }),
    2,
  )
  assert.equal(
    nextYouTubeStallCountAfterInvocation({
      prevBytes: 100,
      bytesUploaded: 100,
      stallCount: 2,
      chunksSent: 1,
    }),
    3,
  )
  assert.equal(
    nextYouTubeStallCountAfterInvocation({
      prevBytes: 100,
      bytesUploaded: 200,
      stallCount: 2,
      chunksSent: 1,
    }),
    0,
  )
  assert.doesNotThrow(() => assertYouTubeStallCeiling(4))
  assert.throws(
    () => assertYouTubeStallCeiling(5),
    (e: unknown) => e instanceof YouTubeApiError && e.code === 'stalled_upload' && /no avanzó/i.test(e.message),
  )
})

test('assertYouTubeUploadSessionUri: https *.googleapis.com only', () => {
  assert.equal(
    assertYouTubeUploadSessionUri('https://www.googleapis.com/upload/youtube/v3/videos?upload_id=1'),
    'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=1',
  )
  assert.match(
    assertYouTubeUploadSessionUri('https://upload.googleapis.com/foo'),
    /upload\.googleapis\.com/,
  )
  assert.throws(
    () => assertYouTubeUploadSessionUri('http://www.googleapis.com/x'),
    (e: unknown) => e instanceof YouTubeApiError && e.code === 'bad_session_uri',
  )
  assert.throws(
    () => assertYouTubeUploadSessionUri('https://evil.example.com/x'),
    (e: unknown) => e instanceof YouTubeApiError && e.code === 'bad_session_uri',
  )
  assert.throws(
    () => assertYouTubeUploadSessionUri('https://googleapis.com.evil.com/x'),
    (e: unknown) => e instanceof YouTubeApiError && e.code === 'bad_session_uri',
  )
})

test('uploadResumableChunk passes contentType through', async () => {
  const session = 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=ct'
  const calls = mockFetch((call) => {
    if (call.url === session && call.method === 'PUT') {
      return new Response(null, { status: 308, headers: { range: 'bytes=0-9' } })
    }
    return new Response('unexpected', { status: 500 })
  })
  await uploadResumableChunk({
    sessionUri: session,
    accessToken: 'tok',
    bytes: new Uint8Array(10),
    start: 0,
    total: 100,
    contentType: 'video/quicktime',
  })
  assert.equal(calls[0]?.headers['content-type'], 'video/quicktime')
})

test('youtubeTokenColumns can omit needs_reconnect for deploy-before-migration writes', () => {
  const key = Buffer.alloc(32, 7).toString('base64')
  const prev = process.env.SOCIAL_TOKEN_ENCRYPTION_KEY
  process.env.SOCIAL_TOKEN_ENCRYPTION_KEY = key
  try {
    const tokens = {
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: new Date().toISOString(),
      scope: 's',
      tokenType: 'Bearer',
    }
    const withCol = youtubeTokenColumns(tokens)
    assert.equal(withCol.needs_reconnect, false)
    const without = youtubeTokenColumns(tokens, null, { includeNeedsReconnect: false })
    assert.equal('needs_reconnect' in without, false)
  } finally {
    if (prev === undefined) delete process.env.SOCIAL_TOKEN_ENCRYPTION_KEY
    else process.env.SOCIAL_TOKEN_ENCRYPTION_KEY = prev
  }
})

test('displayMediaType labels YouTube reels as video', () => {
  assert.equal(displayMediaType('reel', ['https://x/v.mp4']), 'reel')
  assert.equal(displayMediaType('reel', ['https://x/v.mp4'], 'youtube'), 'video')
  assert.equal(displayMediaType('reel', ['https://x/v.mp4'], 'instagram'), 'reel')
  assert.equal(displayMediaType('image', ['a', 'b']), 'carrusel')
})

test('Alto5: rethrowYouTubeRefreshFailure preserves YouTubeApiError and network cause', () => {
  const auth = new YouTubeApiError('invalid_grant', 'revoked', 401, false)
  assert.throws(
    () => rethrowYouTubeRefreshFailure(auth),
    (e: unknown) => e === auth && isYouTubeAuthError(e),
  )
  const quota = new YouTubeApiError('quotaExceeded', 'Cuota', 403, false)
  assert.throws(
    () => rethrowYouTubeRefreshFailure(quota),
    (e: unknown) => e === quota && isYouTubeQuotaError(e),
  )
  const net = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })
  let wrapped: unknown
  try {
    rethrowYouTubeRefreshFailure(net)
  } catch (e) {
    wrapped = e
  }
  assert.ok(wrapped instanceof Error)
  assert.match((wrapped as Error).message, /YouTube token refresh failed/)
  assert.equal((wrapped as Error & { cause?: unknown }).cause, net)
  // Wrapped refresh failure must still classify as transient via cause chain.
  assert.equal(isTransientYouTubeError(wrapped), true)
  assert.deepEqual(
    youtubeResumeOnTransientError(wrapped, 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=r', 42),
    {
      state: 'in_progress',
      bytesUploaded: 42,
      sessionUri: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=r',
    },
  )
  // Auth wrapped would break needs_reconnect — must never wrap YouTubeApiError.
  assert.equal(isYouTubeAuthError(wrapped), false)
  assert.throws(
    () => rethrowYouTubeRefreshFailure(new TypeError('fetch failed')),
    (e: unknown) =>
      e instanceof Error &&
      e.cause instanceof TypeError &&
      isTransientYouTubeError(e),
  )
})

test('Bajo5: concurrent refresh wait keys off isFresh, not refresh_token ciphertext', () => {
  const now = Date.parse('2026-03-15T12:00:00.000Z')
  const skew = 5 * 60 * 1000
  // Same refresh_token ciphertext after Google refresh is normal; expiry moved forward.
  assert.equal(
    isYouTubeAccessTokenFresh({ token_expires_at: new Date(now + 60 * 60 * 1000).toISOString() }, now, skew),
    true,
  )
  assert.equal(
    isYouTubeAccessTokenFresh({ token_expires_at: new Date(now + skew).toISOString() }, now, skew),
    false,
  )
  assert.equal(
    isYouTubeAccessTokenFresh({ token_expires_at: new Date(now + skew + 1).toISOString() }, now, skew),
    true,
  )
  assert.equal(isYouTubeAccessTokenFresh({ token_expires_at: null }, now, skew), false)
  // Stale token must not look "ready" just because refresh_token ciphertext was unchanged.
  assert.equal(
    isYouTubeAccessTokenFresh({ token_expires_at: new Date(now - 1000).toISOString() }, now, skew),
    false,
  )
})

test('Medio5: after successful upload, DB finalize failure keeps session (no duplicate re-upload)', () => {
  const mediaId = 'ytVideoAlreadyLive'
  const finalizeErr = new YouTubeUploadCompletedFinalizeError(mediaId, new Error('db down'))
  assert.equal(finalizeErr.keepYouTubeSession, true)
  assert.equal(finalizeErr.mediaId, mediaId)
  assert.equal(isYouTubeUploadCompletedFinalizeError(finalizeErr), true)
  assert.equal(isYouTubeUploadCompletedFinalizeError({ keepYouTubeSession: true }), true)
  assert.equal(isYouTubeUploadCompletedFinalizeError(new Error('other')), false)

  assert.equal(shouldClearYouTubeSessionOnPublishFailure('youtube', new Error('bad request')), true)
  assert.equal(shouldClearYouTubeSessionOnPublishFailure('youtube', finalizeErr), false)
  assert.equal(shouldClearYouTubeSessionOnPublishFailure('instagram', finalizeErr), false)
  assert.equal(shouldClearYouTubeSessionOnPublishFailure(null, new Error('x')), false)

  const kept = youtubeFinalizeDbFailureResult('post-1', mediaId)
  assert.equal(kept.status, 'publishing')
  assert.equal(kept.containerId, mediaId)
  assert.match(kept.message, /without re-uploading/i)
  // Terminal clear still defined for true failures — finalize-db path must not apply it.
  assert.equal(YOUTUBE_SESSION_CLEAR.youtube_upload_session_uri, null)
})

test('Medio5: resume of a completed upload session finalizes via queryUploadOffset (no re-init)', async () => {
  const session = 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=already-done'
  const calls = mockFetch((call) => {
    if (call.url === session && call.method === 'PUT') {
      // Status probe (Content-Range: bytes */size) → video already complete.
      return new Response(JSON.stringify({ id: 'vidAlreadyOnYt', status: { privacyStatus: 'unlisted' } }), {
        status: 200,
      })
    }
    return new Response('unexpected', { status: 500 })
  })
  const offset = await queryUploadOffset(session, 2_000_000, 'tok')
  assert.equal(offset.status, 'complete')
  if (offset.status === 'complete') {
    assert.equal(offset.videoId, 'vidAlreadyOnYt')
    assert.equal(offset.privacyStatus, 'unlisted')
  }
  // Only the status probe — never a new resumable init.
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.method, 'PUT')
  assert.equal(calls[0]?.url, session)
  assert.match(String(calls[0]?.headers['content-range'] ?? ''), /\*\/2000000/)
})
