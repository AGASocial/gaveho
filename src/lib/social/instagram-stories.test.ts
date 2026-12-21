import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  createStoryContainer,
  formatStoryPublishError,
  isStoryVideoUrl,
  MetaApiError,
  waitForStoryContainer,
} from './instagram'
import { advanceStoryPublish } from './story-publish'
import { storyPlatformError } from './validation'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

type Call = { method: string; url: string; body: string }

function mockGraph(handler: (call: Call, n: number) => { status?: number; json: unknown }) {
  const calls: Call[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { method: (init?.method ?? 'GET').toUpperCase(), url: String(input), body: String(init?.body ?? '') }
    calls.push(call)
    const out = handler(call, calls.length)
    return new Response(JSON.stringify(out.json), { status: out.status ?? 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  return calls
}

test('createStoryContainer posts STORIES + image_url and never sends a caption', async () => {
  const calls = mockGraph(() => ({ json: { id: 'c-photo' } }))
  const id = await createStoryContainer({
    token: 'tok',
    host: 'instagram',
    igUserId: '1784',
    imageUrl: 'https://cdn.example/story.jpg',
  })
  assert.equal(id, 'c-photo')
  assert.equal(calls.length, 1)
  assert.match(calls[0].url, /\/1784\/media$/)
  const params = new URLSearchParams(calls[0].body)
  assert.equal(params.get('media_type'), 'STORIES')
  assert.equal(params.get('image_url'), 'https://cdn.example/story.jpg')
  assert.equal(params.get('video_url'), null)
  assert.equal(params.get('caption'), null)
})

test('createStoryContainer posts STORIES + video_url', async () => {
  const calls = mockGraph(() => ({ json: { id: 'c-video' } }))
  const id = await createStoryContainer({
    token: 'tok',
    host: 'facebook',
    igUserId: '1784',
    videoUrl: 'https://cdn.example/story.mp4',
  })
  assert.equal(id, 'c-video')
  const params = new URLSearchParams(calls[0].body)
  assert.equal(params.get('media_type'), 'STORIES')
  assert.equal(params.get('video_url'), 'https://cdn.example/story.mp4')
  assert.equal(params.get('image_url'), null)
  assert.equal(params.get('caption'), null)
})

test('waitForStoryContainer polls until FINISHED and stops on ERROR', async () => {
  let n = 0
  mockGraph((call) => {
    if (call.url.includes('status_code')) {
      n += 1
      return { json: { status_code: n < 2 ? 'IN_PROGRESS' : 'FINISHED' } }
    }
    return { json: {} }
  })
  assert.equal(await waitForStoryContainer({ token: 'tok', host: 'instagram' }, 'c1', 10_000, 1, true), 'finished')

  mockGraph(() => ({ json: { status_code: 'ERROR', status: 'bad codec' } }))
  await assert.rejects(waitForStoryContainer({ token: 'tok', host: 'instagram' }, 'c1', 1000, 1, true), /3–60 s/)
})

test('waitForStoryContainer returns in_progress when the budget runs out', async () => {
  mockGraph(() => ({ json: { status_code: 'IN_PROGRESS' } }))
  assert.equal(await waitForStoryContainer({ token: 'tok', host: 'instagram' }, 'c1', 0, 5000, true), 'in_progress')
})

test('advanceStoryPublish: photo story creates container, publishes, does not send caption', async () => {
  const calls = mockGraph((call) => {
    if (call.method === 'POST' && call.url.endsWith('/media')) return { json: { id: 'ctr' } }
    if (call.url.includes('status_code')) return { json: { status_code: 'FINISHED' } }
    if (call.url.includes('/media_publish')) return { json: { id: 'media-1' } }
    if (call.url.includes('fields=id,permalink')) return { json: { id: 'media-1', permalink: 'https://instagram.com/stories/x/1' } }
    return { json: {} }
  })
  let saved: string | null = null
  const out = await advanceStoryPublish({
    api: { token: 'tok', host: 'instagram', igUserId: '1784' },
    mediaUrl: 'https://cdn.example/posts/a.jpg',
    waitMs: 1000,
    onContainerCreated: async (id) => {
      saved = id
    },
  })
  assert.equal(out.state, 'published')
  if (out.state === 'published') {
    assert.equal(out.mediaId, 'media-1')
    assert.equal(out.created, true)
  }
  assert.equal(saved, 'ctr')
  const create = calls.find((c) => c.method === 'POST' && c.url.endsWith('/media'))
  assert.ok(create)
  assert.equal(new URLSearchParams(create!.body).get('caption'), null)
})

test('advanceStoryPublish: video still processing stays in_progress; resume reuses container_id', async () => {
  mockGraph((call) => {
    if (call.method === 'POST' && call.url.endsWith('/media')) return { json: { id: 'ctr-v' } }
    if (call.url.includes('status_code')) return { json: { status_code: 'IN_PROGRESS' } }
    return { json: {} }
  })
  const first = await advanceStoryPublish({
    api: { token: 'tok', host: 'instagram', igUserId: '1784' },
    mediaUrl: 'https://cdn.example/reels/v.mp4',
    waitMs: 0,
  })
  assert.equal(first.state, 'in_progress')
  if (first.state === 'in_progress') assert.equal(first.containerId, 'ctr-v')

  const calls = mockGraph((call) => {
    if (call.method === 'POST' && call.url.endsWith('/media')) return { json: { id: 'should-not-create' } }
    if (call.url.includes('status_code')) return { json: { status_code: 'FINISHED' } }
    if (call.url.includes('/media_publish')) return { json: { id: 'media-2' } }
    return { json: { id: 'media-2' } }
  })
  const resumed = await advanceStoryPublish({
    api: { token: 'tok', host: 'instagram', igUserId: '1784' },
    mediaUrl: 'https://cdn.example/reels/v.mp4',
    containerId: 'ctr-v',
    containerCreatedAt: new Date().toISOString(),
    waitMs: 1000,
  })
  assert.equal(resumed.state, 'published')
  assert.equal(
    calls.some((c) => c.method === 'POST' && c.url.endsWith('/media')),
    false,
  )
})

test('isStoryVideoUrl detects mp4/mov and storyPlatformError rejects non-Instagram', () => {
  assert.equal(isStoryVideoUrl('https://x/a.mp4'), true)
  assert.equal(isStoryVideoUrl('https://x/a.MOV'), true)
  assert.equal(isStoryVideoUrl('https://x/a.jpg'), false)
  assert.equal(storyPlatformError('instagram'), null)
  assert.match(storyPlatformError('tiktok') ?? '', /Instagram/)
  assert.match(storyPlatformError('youtube') ?? '', /Instagram/)
})

test('formatStoryPublishError mentions a professional account on permission failures', () => {
  const msg = formatStoryPublishError(new MetaApiError(200, 'Permissions error'))
  assert.match(msg, /Business or professional Instagram account/)
  assert.equal(formatStoryPublishError(new Error('timeout')), 'timeout')
})

test('stories migration allows media_type story and reclaims in-flight story containers', () => {
  const sql = readFileSync(path.join(process.cwd(), 'supabase/migrations/20261221003836_gaveho_social_stories.sql'), 'utf8')
  assert.match(sql, /media_type in \('image', 'reel', 'story'\)/)
  assert.match(sql, /gaveho_social_posts_story_single_check/)
  assert.match(sql, /cardinality\(media_urls\) = 1/)
  assert.match(sql, /platform <> 'tiktok' or media_type = 'reel'/)
  assert.match(sql, /platform <> 'youtube' or media_type = 'reel'/)
  assert.match(sql, /media_type in \('reel', 'story'\)/)
  assert.match(sql, /grant execute on function public.gaveho_claim_due_social_posts\(integer\) to service_role/)
})
