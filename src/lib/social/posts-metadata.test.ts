import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  isMetadataConstraintViolationError,
  isMetadataStorageUnavailableError,
  METADATA_SIZE_LIMIT_MESSAGE,
  METADATA_STORAGE_UNAVAILABLE,
} from './post-metadata'
import { createSocialPosts, PostError, type CreateSocialPostFn } from './posts'
import type { CreatePostInput } from './validation'

const PRIMARY = '11111111-1111-4111-8111-111111111111'
const ALSO = '22222222-2222-4222-8222-222222222222'
const META = { producer: 'gaveho-bot', style: 'clay-3d', tags: ['cine'] }

function baseInput(overrides: Partial<CreatePostInput> = {}): CreatePostInput {
  return {
    accountId: PRIMARY,
    caption: 'hi',
    mediaUrls: ['https://example.com/x.jpg'],
    mode: 'draft',
    scheduledAt: null,
    mediaType: 'image',
    coverUrl: null,
    thumbOffset: null,
    shareToFeed: true,
    tiktok: null,
    youtube: null,
    alsoAccountIds: [ALSO],
    metadata: META,
    agentKeyId: '33333333-3333-4333-8333-333333333333',
    producer: 'claude-reels',
    generationContext: { hook_text: 'hola', image_prompts: ['a'] },
    producerContextRequested: true,
    ...overrides,
  }
}

test('createSocialPosts copies metadata onto every also_accounts insert (mocked store)', async () => {
  const calls: CreatePostInput[] = []
  const createOne: CreateSocialPostFn = async (input) => {
    calls.push(structuredClone(input))
    return {
      post: {
        id: `post-${input.accountId.slice(0, 8)}`,
        account_id: input.accountId,
        platform: 'instagram',
        caption: input.caption,
        media_urls: input.mediaUrls,
        media_type: input.mediaType,
        cover_url: null,
        thumb_offset: null,
        share_to_feed: true,
        container_id: null,
        container_created_at: null,
        status: 'draft',
        scheduled_at: null,
        metadata: input.metadata ?? null,
        producer: input.producer ?? null,
        agent_key_id: input.agentKeyId ?? null,
        generation_context: input.generationContext ?? null,
      } as Awaited<ReturnType<CreateSocialPostFn>>['post'],
      result: null,
    }
  }

  const outcomes = await createSocialPosts(baseInput(), null, {}, {
    createOne,
    loadAccounts: async () => [
      { id: PRIMARY, platform: 'instagram', is_active: true },
      { id: ALSO, platform: 'instagram', is_active: true },
    ],
  })

  assert.equal(outcomes.length, 2)
  assert.ok(outcomes.every((o) => o.ok))
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].metadata, META)
  assert.deepEqual(calls[1].metadata, META)
  assert.equal(calls[0].producer, 'claude-reels')
  assert.equal(calls[1].producer, 'claude-reels')
  assert.equal(calls[0].agentKeyId, '33333333-3333-4333-8333-333333333333')
  assert.equal(calls[1].agentKeyId, '33333333-3333-4333-8333-333333333333')
  assert.deepEqual(calls[0].generationContext, { hook_text: 'hola', image_prompts: ['a'] })
  assert.deepEqual(calls[1].generationContext, { hook_text: 'hola', image_prompts: ['a'] })
  assert.equal(calls[0].accountId, PRIMARY)
  assert.equal(calls[1].accountId, ALSO)
  assert.deepEqual(calls[0].alsoAccountIds, [])
  assert.deepEqual(calls[1].alsoAccountIds, [])
  // Independent copies: mutating one call's metadata must not affect the other.
  ;(calls[0].metadata as Record<string, unknown>).producer = 'mutated'
  assert.equal((calls[1].metadata as Record<string, unknown>).producer, 'gaveho-bot')
})

test('createSocialPosts: primary failure with also_accounts still attempts copies; partial ok', async () => {
  const createOne: CreateSocialPostFn = async (input) => {
    if (input.accountId === PRIMARY) throw new PostError(500, 'primary insert failed')
    return {
      post: {
        id: 'also-ok',
        account_id: input.accountId,
        platform: 'instagram',
        caption: input.caption,
        media_urls: input.mediaUrls,
        media_type: input.mediaType,
        cover_url: null,
        thumb_offset: null,
        share_to_feed: true,
        container_id: null,
        container_created_at: null,
        status: 'draft',
        scheduled_at: null,
        metadata: input.metadata ?? null,
      } as Awaited<ReturnType<CreateSocialPostFn>>['post'],
      result: null,
    }
  }

  const outcomes = await createSocialPosts(baseInput(), null, {}, {
    createOne,
    loadAccounts: async () => [
      { id: PRIMARY, platform: 'instagram', is_active: true },
      { id: ALSO, platform: 'instagram', is_active: true },
    ],
  })

  assert.equal(outcomes.length, 2)
  assert.equal(outcomes[0].ok, false)
  if (!outcomes[0].ok) assert.match(outcomes[0].error, /primary insert/)
  assert.equal(outcomes[1].ok, true)
  if (outcomes[1].ok) assert.deepEqual(outcomes[1].post.metadata, META)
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

test('isMetadataConstraintViolationError maps 23514 and gaveho_metadata_too_large', () => {
  assert.equal(isMetadataConstraintViolationError({ code: '23514' }), true)
  assert.equal(
    isMetadataConstraintViolationError({
      message: 'gaveho_metadata_too_large: metadata exceeds 32 KiB after merge (max 32768 bytes)',
    }),
    true,
  )
  assert.equal(
    isMetadataConstraintViolationError({
      message: 'new row for relation "gaveho_social_posts" violates check constraint "gaveho_social_posts_metadata_object_check"',
    }),
    true,
  )
  assert.equal(isMetadataConstraintViolationError({ code: '23505' }), false)
  assert.match(METADATA_SIZE_LIMIT_MESSAGE, /32768|32/)
})
