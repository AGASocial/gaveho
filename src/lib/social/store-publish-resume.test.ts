import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { encryptToken } from './crypto'
import { MetaApiError } from './instagram'
import {
  formatInstagramPublishFailureMessage,
  isLocalInstagramAccountFailure,
  isTransientInstagramResumeFailure,
  publishClaimedPost,
  shouldKeepInstagramPublishingOnFailure,
  type ClaimedPost,
} from './store'

const originalFetch = globalThis.fetch
const TEST_KEY = randomBytes(32).toString('base64')
const SUPABASE_URL = 'http://supabase.test'

process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test'
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-test'
process.env.SOCIAL_TOKEN_ENCRYPTION_KEY = TEST_KEY

afterEach(() => {
  globalThis.fetch = originalFetch
})

type Account = {
  id: string
  platform: string
  api_host: string
  ig_user_id: string
  access_token_encrypted: string
  is_active: boolean
}

type Patch = { url: string; body: Record<string, unknown> }

function claimed(over: Partial<ClaimedPost> = {}): ClaimedPost {
  return {
    id: 'post-1',
    account_id: 'acc-1',
    caption: 'reel caption',
    media_urls: ['https://cdn.example/story.jpg'],
    media_type: 'story',
    platform: 'instagram',
    container_id: 'ctr-inflight',
    container_created_at: new Date().toISOString(),
    ...over,
  }
}

function mockPublishIo(opts: {
  account: Account
  graph?: (url: string, method: string) => { status?: number; json: unknown } | null
}) {
  const patches: Patch[] = []
  const graphCalls: { method: string; url: string }[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    if (url.startsWith(SUPABASE_URL)) {
      if (url.includes('/gaveho_social_accounts')) {
        return new Response(JSON.stringify(opts.account), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (method === 'PATCH' && url.includes('/gaveho_social_posts')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        patches.push({ url, body })
        return new Response(JSON.stringify([{ id: 'post-1' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/gaveho_social_posts')) {
        return new Response(JSON.stringify({ published_media_id: null, published_permalink: null }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ message: `unhandled ${method} ${url}` }), { status: 500 })
    }
    graphCalls.push({ method, url })
    const out = opts.graph?.(url, method) ?? { json: {} }
    if (out === null) throw new TypeError('fetch failed')
    return new Response(JSON.stringify(out.json), {
      status: out.status ?? 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  return { patches, graphCalls }
}

function lastStatusPatch(patches: Patch[]) {
  return [...patches].reverse().find((p) => 'status' in p.body || 'last_attempt_at' in p.body)
}

function createdContainer(graphCalls: { method: string; url: string }[]) {
  return graphCalls.some((c) => c.method === 'POST' && /\/media$/.test(new URL(c.url).pathname))
}

test('local account and decrypt errors are not treated as transient resume failures', () => {
  assert.equal(isLocalInstagramAccountFailure(new Error('Social account is disabled.')), true)
  assert.equal(isLocalInstagramAccountFailure(new Error('Social account not found.')), true)
  assert.equal(isLocalInstagramAccountFailure(new Error('Unsupported encrypted token format.')), true)
  assert.equal(isTransientInstagramResumeFailure(new Error('Social account is disabled.')), false)
  assert.equal(isTransientInstagramResumeFailure(new MetaApiError(2, 'upstream timeout')), true)
  assert.equal(isTransientInstagramResumeFailure(new TypeError('fetch failed')), true)
  assert.match(formatInstagramPublishFailureMessage(new Error('Social account is disabled.'), true), /Check the Instagram account\/connection/)
  assert.equal(
    shouldKeepInstagramPublishingOnFailure({
      persistFailed: false,
      igContainer: 'ctr',
      cause: new Error('Social account is disabled.'),
      confirmedIgContainerFailure: false,
      keepContainerFailure: false,
      metaPublished: false,
    }),
    false,
  )
  assert.equal(
    shouldKeepInstagramPublishingOnFailure({
      persistFailed: false,
      igContainer: 'ctr',
      cause: new MetaApiError(2, 'upstream timeout'),
      confirmedIgContainerFailure: false,
      keepContainerFailure: false,
      metaPublished: false,
    }),
    true,
  )
  assert.equal(
    shouldKeepInstagramPublishingOnFailure({
      persistFailed: false,
      igContainer: 'ctr',
      cause: new Error('boom'),
      confirmedIgContainerFailure: false,
      keepContainerFailure: false,
      metaPublished: false,
    }),
    false,
  )
  assert.equal(
    shouldKeepInstagramPublishingOnFailure({
      persistFailed: false,
      igContainer: 'ctr',
      cause: new Error('Could not save published status.'),
      confirmedIgContainerFailure: false,
      keepContainerFailure: false,
      metaPublished: true,
    }),
    true,
  )
})

test('resume of in-flight Story whose account is disabled ends failed and keeps container_id', async () => {
  const { patches, graphCalls } = mockPublishIo({
    account: {
      id: 'acc-1',
      platform: 'instagram',
      api_host: 'instagram',
      ig_user_id: '1784',
      access_token_encrypted: encryptToken('tok', TEST_KEY),
      is_active: false,
    },
  })
  const result = await publishClaimedPost(claimed(), { reelWaitMs: 0 })
  assert.equal(result.status, 'failed')
  if (result.status === 'failed') {
    assert.match(result.error, /Social account is disabled/)
    assert.match(result.error, /Check the Instagram account\/connection before retrying/)
  }
  const patch = lastStatusPatch(patches)
  assert.equal(patch?.body.status, 'failed')
  assert.equal('container_id' in (patch?.body ?? {}), false)
  assert.equal(graphCalls.length, 0)
})

test('resume of in-flight Reel whose account is disabled ends failed and keeps container_id', async () => {
  const { patches, graphCalls } = mockPublishIo({
    account: {
      id: 'acc-1',
      platform: 'instagram',
      api_host: 'instagram',
      ig_user_id: '1784',
      access_token_encrypted: encryptToken('tok', TEST_KEY),
      is_active: false,
    },
  })
  const result = await publishClaimedPost(
    claimed({ media_type: 'reel', media_urls: ['https://cdn.example/reel.mp4'], container_id: 'reel-inflight' }),
    { reelWaitMs: 0 },
  )
  assert.equal(result.status, 'failed')
  const patch = lastStatusPatch(patches)
  assert.equal(patch?.body.status, 'failed')
  assert.equal('container_id' in (patch?.body ?? {}), false)
  assert.equal(graphCalls.length, 0)
})

test('resume of in-flight Story whose token cannot be decrypted ends failed and keeps container_id', async () => {
  const { patches } = mockPublishIo({
    account: {
      id: 'acc-1',
      platform: 'instagram',
      api_host: 'instagram',
      ig_user_id: '1784',
      access_token_encrypted: 'not-a-valid-ciphertext',
      is_active: true,
    },
  })
  const result = await publishClaimedPost(claimed(), { reelWaitMs: 0 })
  assert.equal(result.status, 'failed')
  if (result.status === 'failed') {
    assert.match(result.error, /Unsupported encrypted token format/)
    assert.match(result.error, /Check the Instagram account\/connection before retrying/)
  }
  const patch = lastStatusPatch(patches)
  assert.equal(patch?.body.status, 'failed')
  assert.equal('container_id' in (patch?.body ?? {}), false)
})

test('later retry of a failed Story with stored PUBLISHED container resumes it and does not create a new one', async () => {
  const { graphCalls } = mockPublishIo({
    account: {
      id: 'acc-1',
      platform: 'instagram',
      api_host: 'instagram',
      ig_user_id: '1784',
      access_token_encrypted: encryptToken('tok', TEST_KEY),
      is_active: true,
    },
    graph: (url) => {
      if (url.includes('/media') && url.includes('status_code')) return { json: { status_code: 'PUBLISHED' } }
      if (url.includes('status_code')) return { json: { status_code: 'PUBLISHED' } }
      if (url.includes('/media_publish')) return { json: { id: 'should-not-republish' } }
      if (url.includes('/1784/media')) return { json: { id: 'should-not-create' } }
      return { json: {} }
    },
  })
  const result = await publishClaimedPost(claimed({ container_id: 'ctr-inflight' }), { reelWaitMs: 1000 })
  assert.equal(result.status, 'published')
  assert.equal(createdContainer(graphCalls), false)
  assert.equal(
    graphCalls.some((c) => c.url.includes('/media_publish')),
    false,
  )
})

test('later retry of a failed Reel with stored PUBLISHED container resumes it and does not create a new one', async () => {
  const { graphCalls } = mockPublishIo({
    account: {
      id: 'acc-1',
      platform: 'instagram',
      api_host: 'instagram',
      ig_user_id: '1784',
      access_token_encrypted: encryptToken('tok', TEST_KEY),
      is_active: true,
    },
    graph: (url) => {
      if (url.includes('status_code')) return { json: { status_code: 'PUBLISHED' } }
      if (url.includes('/media_publish')) return { json: { id: 'should-not-republish' } }
      if (url.includes('/1784/media')) return { json: { id: 'should-not-create' } }
      return { json: {} }
    },
  })
  const result = await publishClaimedPost(
    claimed({ media_type: 'reel', media_urls: ['https://cdn.example/reel.mp4'], container_id: 'reel-inflight' }),
    { reelWaitMs: 1000 },
  )
  assert.equal(result.status, 'published')
  assert.equal(createdContainer(graphCalls), false)
  assert.equal(
    graphCalls.some((c) => c.url.includes('/media_publish')),
    false,
  )
})

test('transient Graph errors on Story/Reel resume keep publishing', async () => {
  const storyIo = mockPublishIo({
    account: {
      id: 'acc-1',
      platform: 'instagram',
      api_host: 'instagram',
      ig_user_id: '1784',
      access_token_encrypted: encryptToken('tok', TEST_KEY),
      is_active: true,
    },
    graph: () => ({ status: 500, json: { error: { message: 'upstream timeout', code: 2 } } }),
  })
  const story = await publishClaimedPost(claimed(), { reelWaitMs: 0 })
  assert.equal(story.status, 'publishing')
  if (story.status === 'publishing') assert.equal(story.containerId, 'ctr-inflight')
  assert.equal(
    storyIo.patches.some((p) => p.body.status === 'failed'),
    false,
  )
  assert.equal(createdContainer(storyIo.graphCalls), false)

  const reelIo = mockPublishIo({
    account: {
      id: 'acc-1',
      platform: 'instagram',
      api_host: 'instagram',
      ig_user_id: '1784',
      access_token_encrypted: encryptToken('tok', TEST_KEY),
      is_active: true,
    },
    graph: () => ({ status: 500, json: { error: { message: 'upstream timeout', code: 2 } } }),
  })
  const reel = await publishClaimedPost(
    claimed({ media_type: 'reel', media_urls: ['https://cdn.example/reel.mp4'], container_id: 'reel-inflight' }),
    { reelWaitMs: 0 },
  )
  assert.equal(reel.status, 'publishing')
  if (reel.status === 'publishing') assert.equal(reel.containerId, 'reel-inflight')
  assert.equal(
    reelIo.patches.some((p) => p.body.status === 'failed'),
    false,
  )
})

test('admin retry still accepts failed rows and Story/Reel retries keep container_id', () => {
  const admin = readFileSync(path.join(process.cwd(), 'src/components/admin/social-publisher.tsx'), 'utf8')
  assert.match(admin, /\['draft', 'scheduled', 'failed'\]\.includes\(p\.status\)/)
  const route = readFileSync(path.join(process.cwd(), 'src/app/api/admin/social/posts/[id]/publish/route.ts'), 'utf8')
  assert.match(route, /claim\.in\('status', \['draft', 'scheduled', 'failed'\]\)/)
  assert.match(route, /current\.media_type === 'story' \|\| current\.media_type === 'reel'/)
})
