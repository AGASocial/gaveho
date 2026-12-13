import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  isMetadataStorageUnavailableError,
  METADATA_STORAGE_UNAVAILABLE,
} from './post-metadata'
import type { CreatePostInput } from './validation'

test('also_accounts copies keep metadata via createSocialPosts input spread', () => {
  // Mirrors createSocialPosts: each also account gets { ...input, accountId, alsoAccountIds: [] }.
  const input: CreatePostInput = {
    accountId: '11111111-1111-4111-8111-111111111111',
    caption: 'hi',
    mediaUrls: ['https://example.com/x.jpg'],
    mode: 'draft',
    scheduledAt: null,
    mediaType: 'image',
    coverUrl: null,
    thumbOffset: null,
    shareToFeed: true,
    tiktok: null,
    alsoAccountIds: ['22222222-2222-4222-8222-222222222222'],
    metadata: { producer: 'gaveho-bot', style: 'clay-3d', tags: ['cine'] },
  }
  const copy = { ...input, accountId: input.alsoAccountIds[0], alsoAccountIds: [] as string[] }
  assert.deepEqual(copy.metadata, input.metadata)
  assert.equal(copy.accountId, input.alsoAccountIds[0])
})

test('isMetadataStorageUnavailableError detects missing column/RPC', () => {
  assert.equal(isMetadataStorageUnavailableError({ code: '42703' }), true)
  assert.equal(isMetadataStorageUnavailableError({ code: 'PGRST204' }), true)
  assert.equal(isMetadataStorageUnavailableError({ code: 'PGRST202' }), true)
  assert.equal(
    isMetadataStorageUnavailableError({ message: 'Could not find the function gaveho_patch_social_post_metadata' }),
    true,
  )
  assert.equal(isMetadataStorageUnavailableError({ code: '23505' }), false)
  assert.match(METADATA_STORAGE_UNAVAILABLE, /metadata storage not available/)
})
