import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  deferredClaimResetPatch,
  NON_YOUTUBE_DEFER_FLOOR_MS,
  shouldDeferClaimedPost,
  storyCaptureDurationMs,
  STORY_CAPTURE_MAX_DURATION_MS,
  STORY_CAPTURE_MIN_REMAINING_MS,
  YOUTUBE_MIN_START_BUDGET_MS,
  youtubeBudgetForRemaining,
} from './publisher-run'
import { YOUTUBE_CHUNK_RESERVE_MS, YOUTUBE_UPLOAD_BUDGET_MS } from './youtube'

test('cron defer: YouTube needs reserve+margin; non-YouTube keeps short floor', () => {
  assert.equal(YOUTUBE_MIN_START_BUDGET_MS, YOUTUBE_CHUNK_RESERVE_MS + 5_000)
  assert.ok(YOUTUBE_MIN_START_BUDGET_MS > NON_YOUTUBE_DEFER_FLOOR_MS)

  assert.equal(shouldDeferClaimedPost('youtube', YOUTUBE_MIN_START_BUDGET_MS - 1), true)
  assert.equal(shouldDeferClaimedPost('youtube', YOUTUBE_MIN_START_BUDGET_MS), false)
  assert.equal(shouldDeferClaimedPost('instagram', NON_YOUTUBE_DEFER_FLOOR_MS - 1), true)
  assert.equal(shouldDeferClaimedPost('instagram', NON_YOUTUBE_DEFER_FLOOR_MS), false)
  assert.equal(shouldDeferClaimedPost('tiktok', 9_999), true)
})

test('cron defer reset undoes claim publish_attempts increment', () => {
  // Claim RPC returns publish_attempts after +1.
  assert.deepEqual(deferredClaimResetPatch(1), { status: 'scheduled', publish_attempts: 0 })
  assert.deepEqual(deferredClaimResetPatch(5), { status: 'scheduled', publish_attempts: 4 })
  assert.deepEqual(deferredClaimResetPatch(0), { status: 'scheduled', publish_attempts: 0 })
  assert.deepEqual(deferredClaimResetPatch(null), { status: 'scheduled', publish_attempts: 0 })
})

test('youtubeBudgetForRemaining never below min start and caps at upload budget', () => {
  assert.equal(youtubeBudgetForRemaining(YOUTUBE_MIN_START_BUDGET_MS), YOUTUBE_MIN_START_BUDGET_MS)
  assert.equal(youtubeBudgetForRemaining(100_000), 95_000)
  assert.equal(youtubeBudgetForRemaining(500_000), YOUTUBE_UPLOAD_BUDGET_MS)
})

test('storyCaptureDurationMs requires 20s remaining and caps at 45s with a 5s margin', () => {
  assert.equal(STORY_CAPTURE_MIN_REMAINING_MS, 20_000)
  assert.equal(STORY_CAPTURE_MAX_DURATION_MS, 45_000)
  assert.equal(storyCaptureDurationMs(19_999), null)
  assert.equal(storyCaptureDurationMs(20_000), 15_000)
  assert.equal(storyCaptureDurationMs(28_000), 23_000)
  assert.equal(storyCaptureDurationMs(40_000), 35_000)
  assert.equal(storyCaptureDurationMs(50_000), STORY_CAPTURE_MAX_DURATION_MS)
  assert.equal(storyCaptureDurationMs(280_000), STORY_CAPTURE_MAX_DURATION_MS)
})
