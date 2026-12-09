import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  isAcceptableThumbnailContentType,
  isThumbnailStoragePath,
  isVideoMediaUrl,
  MAX_THUMBNAIL_BACKFILL_PER_ACCOUNT,
  selectPostsForThumbnailBackfill,
  selectRendimientoThumb,
  thumbnailStoragePath,
  THUMBNAIL_STORAGE_PREFIX,
} from './post-thumbnails'

const POST_ID = '550e8400-e29b-41d4-a716-446655440000'
const MP4 =
  'https://xyz.supabase.co/storage/v1/object/public/gaveho-social/agent/acc/vid.mp4'
const JPG =
  'https://xyz.supabase.co/storage/v1/object/public/gaveho-social/posts/2026/01/img.jpg'
const COVER =
  'https://xyz.supabase.co/storage/v1/object/public/gaveho-social/posts/2026/01/cover.jpg'
const STORED_THUMB =
  'https://xyz.supabase.co/storage/v1/object/public/gaveho-social/thumbnails/550e8400-e29b-41d4-a716-446655440000.jpg'

test('isVideoMediaUrl detects video extensions and ignores images', () => {
  assert.equal(isVideoMediaUrl(MP4), true)
  assert.equal(isVideoMediaUrl(`${MP4}?token=1`), true)
  assert.equal(isVideoMediaUrl('https://cdn.example.com/x.MOV'), true)
  assert.equal(isVideoMediaUrl(JPG), false)
  assert.equal(isVideoMediaUrl(null), false)
  assert.equal(isVideoMediaUrl(''), false)
})

test('isAcceptableThumbnailContentType accepts image/* only', () => {
  assert.equal(isAcceptableThumbnailContentType('image/jpeg'), true)
  assert.equal(isAcceptableThumbnailContentType('image/png; charset=utf-8'), true)
  assert.equal(isAcceptableThumbnailContentType('video/mp4'), false)
  assert.equal(isAcceptableThumbnailContentType('application/octet-stream'), false)
  assert.equal(isAcceptableThumbnailContentType(null), false)
})

test('thumbnailStoragePath uses thumbnails/<post_id>.jpg (not agent/)', () => {
  const path = thumbnailStoragePath(POST_ID)
  assert.equal(path, `thumbnails/${POST_ID}.jpg`)
  assert.ok(path.startsWith(THUMBNAIL_STORAGE_PREFIX))
  assert.equal(path.startsWith('agent/'), false)
  assert.equal(isThumbnailStoragePath(path), true)
  assert.equal(isThumbnailStoragePath(`agent/${POST_ID}/x.mp4`), false)
})

test('selectRendimientoThumb: image post uses first image media URL', () => {
  const choice = selectRendimientoThumb({
    media_type: 'image',
    media_urls: [JPG],
    cover_url: null,
    thumbnail_url: null,
  })
  assert.equal(choice.kind, 'image')
  assert.equal(choice.url, JPG)
  assert.equal(choice.videoUrl, null)
})

test('selectRendimientoThumb: carousel skips video URLs in media_urls', () => {
  const choice = selectRendimientoThumb({
    media_type: 'image',
    media_urls: [MP4, JPG],
    cover_url: null,
    thumbnail_url: null,
  })
  assert.equal(choice.kind, 'image')
  assert.equal(choice.url, JPG)
})

test('selectRendimientoThumb: reel prefers cover_url over stored thumbnail', () => {
  const choice = selectRendimientoThumb({
    media_type: 'reel',
    media_urls: [MP4],
    cover_url: COVER,
    thumbnail_url: STORED_THUMB,
  })
  assert.equal(choice.kind, 'image')
  assert.equal(choice.url, COVER)
  assert.equal(choice.videoUrl, MP4)
})

test('selectRendimientoThumb: reel uses stored thumbnail when cover_url absent', () => {
  const choice = selectRendimientoThumb({
    media_type: 'reel',
    media_urls: [MP4],
    cover_url: null,
    thumbnail_url: STORED_THUMB,
  })
  assert.equal(choice.kind, 'image')
  assert.equal(choice.url, STORED_THUMB)
  assert.equal(choice.videoUrl, MP4)
})

test('selectRendimientoThumb: reel without cover/thumbnail falls back to video (never mp4 as image)', () => {
  const choice = selectRendimientoThumb({
    media_type: 'reel',
    media_urls: [MP4],
    cover_url: null,
    thumbnail_url: null,
  })
  assert.equal(choice.kind, 'video')
  assert.equal(choice.url, MP4)
  assert.equal(isVideoMediaUrl(choice.url), true)
})

test('selectRendimientoThumb: never treats video cover_url as image', () => {
  const choice = selectRendimientoThumb({
    media_type: 'reel',
    media_urls: [MP4],
    cover_url: MP4,
    thumbnail_url: null,
  })
  assert.equal(choice.kind, 'video')
  assert.equal(choice.url, MP4)
})

test('selectRendimientoThumb: empty reel → none', () => {
  const choice = selectRendimientoThumb({
    media_type: 'reel',
    media_urls: [],
    cover_url: null,
    thumbnail_url: null,
  })
  assert.equal(choice.kind, 'none')
  assert.equal(choice.url, null)
})

test('selectPostsForThumbnailBackfill: only published IG reels missing thumbnail', () => {
  const selected = selectPostsForThumbnailBackfill(
    [
      {
        id: 'img-1',
        platform: 'instagram',
        media_type: 'image',
        published_media_id: 'm1',
        published_at: '2026-12-01T00:00:00Z',
        thumbnail_url: null,
      },
      {
        id: 'reel-has',
        platform: 'instagram',
        media_type: 'reel',
        published_media_id: 'm2',
        published_at: '2026-12-02T00:00:00Z',
        thumbnail_url: STORED_THUMB,
      },
      {
        id: 'reel-old',
        platform: 'instagram',
        media_type: 'reel',
        published_media_id: 'm3',
        published_at: '2026-11-01T00:00:00Z',
        thumbnail_url: null,
      },
      {
        id: 'reel-new',
        platform: 'instagram',
        media_type: 'reel',
        published_media_id: 'm4',
        published_at: '2026-12-08T00:00:00Z',
        thumbnail_url: null,
      },
      {
        id: 'tt',
        platform: 'tiktok',
        media_type: 'reel',
        published_media_id: 'm5',
        published_at: '2026-12-08T00:00:00Z',
        thumbnail_url: null,
      },
      {
        id: 'no-media',
        platform: 'instagram',
        media_type: 'reel',
        published_media_id: null,
        published_at: '2026-12-08T00:00:00Z',
        thumbnail_url: null,
      },
    ],
    10,
  )
  assert.deepEqual(
    selected.map((p) => p.id),
    ['reel-new', 'reel-old'],
  )
})

test('selectPostsForThumbnailBackfill: respects max cap', () => {
  const posts = Array.from({ length: 5 }, (_, i) => ({
    id: `r-${i}`,
    platform: 'instagram',
    media_type: 'reel',
    published_media_id: `m-${i}`,
    published_at: `2026-12-0${i + 1}T00:00:00Z`,
    thumbnail_url: null,
  }))
  assert.equal(selectPostsForThumbnailBackfill(posts, 2).length, 2)
  assert.ok(MAX_THUMBNAIL_BACKFILL_PER_ACCOUNT >= 1)
})
