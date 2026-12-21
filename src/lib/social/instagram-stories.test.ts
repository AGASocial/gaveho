import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  createStoryContainer,
  formatStoryPublishError,
  isStoryVideoUrl,
  MetaApiError,
  waitForReelContainer,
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
  assert.equal(
    formatStoryPublishError(new MetaApiError(10, '(#10) An unexpected error has occurred')),
    'Meta API error 10: (#10) An unexpected error has occurred',
  )
  assert.equal(
    formatStoryPublishError(new MetaApiError(100, 'Unsupported get request. Object with ID does not exist')),
    'Meta API error 100: Unsupported get request. Object with ID does not exist',
  )
})

test('waitForStoryContainer returns published without treating it as ready-to-publish', async () => {
  mockGraph(() => ({ json: { status_code: 'PUBLISHED' } }))
  assert.equal(await waitForStoryContainer({ token: 'tok', host: 'instagram' }, 'c1', 1000, 1, true), 'published')
})

test('advanceStoryPublish: PUBLISHED container finalizes and never calls media_publish', async () => {
  const calls = mockGraph((call) => {
    if (call.method === 'POST' && call.url.endsWith('/media')) return { json: { id: 'should-not-create' } }
    if (call.url.includes('status_code')) return { json: { status_code: 'PUBLISHED' } }
    if (call.url.includes('/media_publish')) return { json: { id: 'should-not-republish' } }
    if (call.url.includes('/stories')) {
      return { json: { data: [{ id: 'story-media-9', permalink: 'https://instagram.com/stories/x/9', timestamp: '2026-12-20T18:00:00+0000' }] } }
    }
    if (call.url.includes('fields=id,permalink')) return { json: { id: 'story-media-9', permalink: 'https://instagram.com/stories/x/9' } }
    return { json: {} }
  })
  const resumed = await advanceStoryPublish({
    api: { token: 'tok', host: 'instagram', igUserId: '1784' },
    mediaUrl: 'https://cdn.example/posts/a.jpg',
    containerId: 'ctr-published',
    containerCreatedAt: '2026-12-20T17:59:00.000Z',
    waitMs: 1000,
  })
  assert.equal(resumed.state, 'published')
  if (resumed.state === 'published') {
    assert.equal(resumed.mediaId, 'story-media-9')
    assert.equal(resumed.permalink, 'https://instagram.com/stories/x/9')
  }
  assert.equal(
    calls.some((c) => c.url.includes('/media_publish')),
    false,
  )
  assert.equal(
    calls.some((c) => c.method === 'POST' && c.url.endsWith('/media')),
    false,
  )
})

test('advanceStoryPublish: PUBLISHED without lookup still skips media_publish', async () => {
  const calls = mockGraph((call) => {
    if (call.url.includes('status_code')) return { json: { status_code: 'PUBLISHED' } }
    if (call.url.includes('/media_publish')) return { json: { id: 'dup' } }
    if (call.url.includes('/stories')) return { json: { data: [] } }
    return { json: {} }
  })
  const resumed = await advanceStoryPublish({
    api: { token: 'tok', host: 'instagram', igUserId: '1784' },
    mediaUrl: 'https://cdn.example/posts/a.jpg',
    containerId: 'ctr-published',
    containerCreatedAt: new Date().toISOString(),
    waitMs: 1000,
  })
  assert.equal(resumed.state, 'published')
  if (resumed.state === 'published') {
    assert.equal(resumed.mediaId, '')
    assert.equal(resumed.permalink, null)
  }
  assert.equal(
    calls.some((c) => c.url.includes('/media_publish')),
    false,
  )
})

test('waitForReelContainer returns published so resume cannot media_publish again', async () => {
  mockGraph(() => ({ json: { status_code: 'PUBLISHED' } }))
  assert.equal(await waitForReelContainer({ token: 'tok', host: 'instagram' }, 'reel-c', 1000, 1), 'published')
})

test('advanceStoryPublish: media_publish error after Meta PUBLISHED finalizes without a second publish', async () => {
  let publishCalls = 0
  const calls = mockGraph((call) => {
    if (call.url.includes('/media_publish')) {
      publishCalls += 1
      return { status: 500, json: { error: { message: 'upstream timeout', code: 2 } } }
    }
    if (call.url.includes('status_code')) {
      return { json: { status_code: publishCalls ? 'PUBLISHED' : 'FINISHED' } }
    }
    if (call.url.includes('/stories')) {
      return { json: { data: [{ id: 'story-media-2', permalink: 'https://instagram.com/stories/x/2', timestamp: '2026-12-20T18:00:00+0000' }] } }
    }
    if (call.url.includes('fields=id,permalink')) return { json: { id: 'story-media-2', permalink: 'https://instagram.com/stories/x/2' } }
    return { json: {} }
  })
  const resumed = await advanceStoryPublish({
    api: { token: 'tok', host: 'instagram', igUserId: '1784' },
    mediaUrl: 'https://cdn.example/posts/a.jpg',
    containerId: 'ctr-finished',
    containerCreatedAt: '2026-12-20T17:59:00.000Z',
    waitMs: 1000,
  })
  assert.equal(resumed.state, 'published')
  if (resumed.state === 'published') assert.equal(resumed.mediaId, 'story-media-2')
  assert.equal(publishCalls, 1)
  assert.equal(
    calls.filter((c) => c.url.includes('/media_publish')).length,
    1,
  )
})

test('advanceStoryPublish: unreadable status after media_publish keeps the container', async () => {
  let publishCalls = 0
  mockGraph((call) => {
    if (call.url.includes('/media_publish')) {
      publishCalls += 1
      return { status: 500, json: { error: { message: 'upstream timeout', code: 2 } } }
    }
    if (call.url.includes('status_code')) {
      if (publishCalls) return { status: 500, json: { error: { message: 'status unavailable', code: 2 } } }
      return { json: { status_code: 'FINISHED' } }
    }
    return { json: {} }
  })
  const resumed = await advanceStoryPublish({
    api: { token: 'tok', host: 'instagram', igUserId: '1784' },
    mediaUrl: 'https://cdn.example/posts/a.jpg',
    containerId: 'ctr-keep',
    containerCreatedAt: new Date().toISOString(),
    waitMs: 1000,
  })
  assert.equal(resumed.state, 'in_progress')
  if (resumed.state === 'in_progress') assert.equal(resumed.containerId, 'ctr-keep')
  assert.equal(publishCalls, 1)
})

test('advanceStoryPublish: expired PUBLISHED container finalizes instead of creating a new Story', async () => {
  const calls = mockGraph((call) => {
    if (call.method === 'POST' && call.url.endsWith('/media')) return { json: { id: 'should-not-create' } }
    if (call.url.includes('status_code')) return { json: { status_code: 'PUBLISHED' } }
    if (call.url.includes('/media_publish')) return { json: { id: 'should-not-republish' } }
    if (call.url.includes('/stories')) return { json: { data: [] } }
    return { json: {} }
  })
  const resumed = await advanceStoryPublish({
    api: { token: 'tok', host: 'instagram', igUserId: '1784' },
    mediaUrl: 'https://cdn.example/posts/a.jpg',
    containerId: 'ctr-old',
    containerCreatedAt: '2026-12-01T00:00:00.000Z',
    waitMs: 1000,
  })
  assert.equal(resumed.state, 'published')
  assert.equal(
    calls.some((c) => c.url.includes('/media_publish') || (c.method === 'POST' && c.url.endsWith('/media'))),
    false,
  )
})

test('admin Story/Reel retry keeps container_id so a published container is not replaced', () => {
  const src = readFileSync(path.join(process.cwd(), 'src/app/api/admin/social/posts/[id]/publish/route.ts'), 'utf8')
  assert.match(src, /current\.media_type === 'story' \|\| current\.media_type === 'reel'/)
  assert.match(src, /container_id: null/)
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
