import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCreatePost } from './validation'

const prefix = 'https://x.supabase.co/storage/v1/object/public/gaveho-social/'
const base = {
  accountId: '6f1c2b3a-1111-4222-8333-944455556666',
  caption: 'hello',
  mediaUrls: [prefix + 'posts/a.jpg'],
  mode: 'now',
}
const now = new Date('2026-11-02T12:00:00Z')

test('accepts a publish-now post', () => {
  assert.equal(parseCreatePost(base, prefix, now).ok, true)
})

test('rejects foreign media urls', () => {
  const r = parseCreatePost({ ...base, mediaUrls: ['https://evil.example/a.jpg'] }, prefix, now)
  assert.equal(r.ok, false)
})

test('requires future schedule time', () => {
  assert.equal(parseCreatePost({ ...base, mode: 'schedule', scheduledAt: '2026-11-01T00:00:00Z' }, prefix, now).ok, false)
  const r = parseCreatePost({ ...base, mode: 'schedule', scheduledAt: '2026-11-03T00:00:00Z' }, prefix, now)
  assert.ok(r.ok && r.value.scheduledAt === '2026-11-03T00:00:00.000Z')
})

test('draft allows empty caption but publish does not', () => {
  assert.equal(parseCreatePost({ ...base, caption: '', mode: 'draft' }, prefix, now).ok, true)
  assert.equal(parseCreatePost({ ...base, caption: '' }, prefix, now).ok, false)
})

test('rejects bad account id and too many images', () => {
  assert.equal(parseCreatePost({ ...base, accountId: 'nope' }, prefix, now).ok, false)
  assert.equal(parseCreatePost({ ...base, mediaUrls: Array(11).fill(prefix + 'a.jpg') }, prefix, now).ok, false)
})

test('reels: one mp4/mov video, optional cover/thumb offset, share_to_feed default true', () => {
  const reel = { ...base, mediaType: 'reel', mediaUrls: [prefix + 'reels/2026/11/v.mp4'] }
  const ok = parseCreatePost(reel, prefix, now)
  assert.ok(ok.ok && ok.value.mediaType === 'reel' && ok.value.shareToFeed === true && ok.value.coverUrl === null)
  const full = parseCreatePost({ ...reel, coverUrl: prefix + 'posts/c.jpg', thumbOffset: 1500, shareToFeed: false }, prefix, now)
  assert.ok(full.ok && full.value.thumbOffset === 1500 && full.value.shareToFeed === false)
  assert.equal(parseCreatePost({ ...reel, mediaUrls: [prefix + 'a.mp4', prefix + 'b.mp4'] }, prefix, now).ok, false)
  assert.equal(parseCreatePost({ ...reel, mediaUrls: [prefix + 'posts/a.jpg'] }, prefix, now).ok, false)
  assert.equal(parseCreatePost({ ...reel, coverUrl: 'https://evil.example/c.jpg' }, prefix, now).ok, false)
  assert.equal(parseCreatePost({ ...reel, thumbOffset: -1 }, prefix, now).ok, false)
  assert.equal(parseCreatePost({ ...base, mediaUrls: [prefix + 'reels/v.mp4'] }, prefix, now).ok, false)
})

test('stories: one jpeg or mp4/mov, caption optional even when publishing', () => {
  const photo = { ...base, mediaType: 'story', mediaUrls: [prefix + 'posts/a.jpg'], caption: '', mode: 'now' }
  const okPhoto = parseCreatePost(photo, prefix, now)
  assert.ok(okPhoto.ok && okPhoto.value.mediaType === 'story' && okPhoto.value.caption === '')
  const video = parseCreatePost({ ...photo, mediaUrls: [prefix + 'reels/2026/11/v.mp4'], mode: 'schedule', scheduledAt: '2026-11-03T00:00:00Z' }, prefix, now)
  assert.ok(video.ok && video.value.mediaType === 'story')
  assert.equal(parseCreatePost({ ...photo, mediaUrls: [] }, prefix, now).ok, false)
  assert.equal(parseCreatePost({ ...photo, mediaUrls: [prefix + 'a.jpg', prefix + 'b.jpg'] }, prefix, now).ok, false)
  assert.equal(parseCreatePost({ ...photo, mediaUrls: [prefix + 'posts/a.png'] }, prefix, now).ok, false)
  const missing = parseCreatePost({ ...photo, mediaUrls: [] }, prefix, now)
  if (!missing.ok) {
    assert.match(missing.error, /photo or a video/)
    assert.equal(missing.status, 400)
  }
  const many = parseCreatePost({ ...photo, mediaUrls: [prefix + 'a.jpg', prefix + 'b.jpg'] }, prefix, now)
  if (!many.ok) {
    assert.match(many.error, /single photo or a single video/)
    assert.equal(many.status, 400)
  }
  const cross = parseCreatePost(
    { ...photo, alsoAccountIds: ['22222222-2222-4222-8222-222222222222'] },
    prefix,
    now,
  )
  assert.equal(cross.ok, false)
  if (!cross.ok) {
    assert.equal(cross.status, 400)
    assert.match(cross.error, /cross-posted/)
  }
})

test('parseCreatePost validates metadata (admin create path)', () => {
  const good = parseCreatePost({ ...base, metadata: { producer: 'claude', tags: ['a'] } }, prefix, now)
  assert.equal(good.ok, true)
  if (good.ok) assert.equal(good.value.metadata?.producer, 'claude')

  const badType = parseCreatePost({ ...base, metadata: [] }, prefix, now)
  assert.equal(badType.ok, false)
  if (!badType.ok) assert.match(badType.error, /object/)

  const pollution = parseCreatePost({ ...base, metadata: { ['__proto__']: { x: 1 } } }, prefix, now)
  assert.equal(pollution.ok, false)

  const over = parseCreatePost(
    { ...base, metadata: { blob: 'a'.repeat(33 * 1024) } },
    prefix,
    now,
  )
  assert.equal(over.ok, false)
  if (!over.ok) assert.match(over.error, /bytes|32/i)

  // null / missing → absent (not stored as null column)
  const absent = parseCreatePost({ ...base, metadata: null }, prefix, now)
  assert.equal(absent.ok, true)
  if (absent.ok) assert.equal(absent.value.metadata, undefined)
})
