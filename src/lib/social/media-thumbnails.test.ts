import { test } from 'node:test'
import assert from 'node:assert/strict'
import { storeReelThumbnailFromUrl } from './media'

const POST_ID = '550e8400-e29b-41d4-a716-446655440000'

test('storeReelThumbnailFromUrl rejects non-Meta CDN hosts before download', async () => {
  await assert.rejects(
    storeReelThumbnailFromUrl(POST_ID, 'https://evil.example/planted.jpg'),
    /allowed Meta CDN/,
  )
})

test('storeReelThumbnailFromUrl rejects http Meta-looking hosts', async () => {
  await assert.rejects(
    storeReelThumbnailFromUrl(POST_ID, 'http://scontent.cdninstagram.com/x.jpg'),
    /allowed Meta CDN/,
  )
})

test('storeReelThumbnailFromUrl rejects path-traversal post ids', async () => {
  await assert.rejects(
    storeReelThumbnailFromUrl('../other', 'https://scontent.cdninstagram.com/x.jpg'),
    /UUID/,
  )
})
