import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  YOUTUBE_AUDIT_NOTE,
  YOUTUBE_CHUNK_MULTIPLE,
  YOUTUBE_CHUNK_SIZE,
  YOUTUBE_STATE_COOKIE,
  YouTubeApiError,
  buildYouTubeAuthorizeUrl,
  initResumableUpload,
  isYouTubeAuthError,
  isYouTubeQuotaError,
  parseYouTubeOptions,
  queryUploadOffset,
  refreshYouTubeAccessToken,
  resolveYouTubeTitle,
  streamResumableUpload,
  youtubeAgentFields,
  youtubeConfig,
  youtubePermalink,
} from './youtube'
import {
  CADENZA_AGENT_KEY_PREFIX,
  GAVEHO_AGENT_KEY_NAME,
  GAVEHO_AGENT_KEY_PREFIX,
  appendAccountIfMissing,
  selectGavehoAgentKeyForYouTubeGrant,
} from './youtube-store'
import { parseCreatePost } from './validation'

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

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown }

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

test('parseYouTubeOptions: lengths, < >, privacy, tags total, title from caption', () => {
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
  const fromCaption = parseYouTubeOptions({}, 'Primera línea\nresto')
  assert.ok(fromCaption.ok)
  if (fromCaption.ok) assert.equal(fromCaption.value?.title, 'Primera línea')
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

test('resolveYouTubeTitle and agent fields include audit note', () => {
  assert.equal(resolveYouTubeTitle({ title: 'T' }, 'c'), 'T')
  assert.equal(resolveYouTubeTitle(null, 'Linea uno\ndos'), 'Linea uno')
  const fields = youtubeAgentFields({ privacyStatus: 'public' }, 'published')
  assert.equal(fields.note, YOUTUBE_AUDIT_NOTE)
  assert.equal(fields.youtube_privacy, 'public')
  assert.equal(youtubePermalink('abc'), 'https://www.youtube.com/watch?v=abc')
})

test('refreshYouTubeAccessToken maps invalid_grant', async () => {
  process.env.GOOGLE_YOUTUBE_CLIENT_ID = 'cid'
  process.env.GOOGLE_YOUTUBE_CLIENT_SECRET = 'sec'
  mockFetch(() => new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'revoked' }), { status: 400 }))
  await assert.rejects(refreshYouTubeAccessToken('rt'), (e: unknown) => e instanceof YouTubeApiError && e.code === 'invalid_grant')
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
  assert.equal(offset, 1)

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

test('quotaExceeded and auth error helpers', () => {
  const q = new YouTubeApiError('quotaExceeded', 'Cuota', 403, true)
  const a = new YouTubeApiError('invalid_grant', 'revoked', 401)
  assert.equal(isYouTubeQuotaError(q), true)
  assert.equal(isYouTubeAuthError(a), true)
  assert.equal(isYouTubeAuthError(q), false)
})

test('GAVEHO Agent key constants exclude Cadenza', () => {
  assert.equal(GAVEHO_AGENT_KEY_PREFIX, 'gsk_1egJQsdK')
  assert.equal(GAVEHO_AGENT_KEY_NAME, 'GAVEHO Agent')
  assert.equal(CADENZA_AGENT_KEY_PREFIX, 'gsk_yWgxPEHj')
  assert.notEqual(GAVEHO_AGENT_KEY_PREFIX, CADENZA_AGENT_KEY_PREFIX)
})

test('auto-grant selection: GAVEHO Agent only; never Cadenza; missing → null', () => {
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
  const { next, changed } = appendAccountIfMissing(gaveho.allowed_account_ids, accountId)
  assert.equal(changed, true)
  assert.deepEqual(next, ['11111111-1111-4111-8111-111111111111', accountId])
  assert.equal(appendAccountIfMissing(next, accountId).changed, false)
  assert.deepEqual(cadenza.allowed_account_ids, [])
})
