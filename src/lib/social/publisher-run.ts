import {
  YOUTUBE_MIN_START_BUDGET_MS,
  YOUTUBE_UPLOAD_BUDGET_MS,
} from './youtube'

/** Leave margin under maxDuration=300 for claim/recovery/response. */
export const RUN_BUDGET_MS = 280_000

/** Story capture after publish needs this much remaining run budget. */
export const STORY_CAPTURE_MIN_REMAINING_MS = 20_000
/** Cap Story capture so publishing + capture stay inside RUN_BUDGET_MS. */
export const STORY_CAPTURE_MAX_DURATION_MS = 25_000
/** Leave this much of remaining time unused when starting Story capture. */
export const STORY_CAPTURE_MARGIN_MS = 5_000

/**
 * Duration passed to Story capture, or null when remaining time is too short.
 * Caller must skip capture when this returns null.
 */
export function storyCaptureDurationMs(remainingMs: number): number | null {
  if (remainingMs < STORY_CAPTURE_MIN_REMAINING_MS) return null
  return Math.min(STORY_CAPTURE_MAX_DURATION_MS, remainingMs - STORY_CAPTURE_MARGIN_MS)
}

/** Non-YouTube posts: defer when less than this remains in the shared run budget. */
export const NON_YOUTUBE_DEFER_FLOOR_MS = 10_000

export { YOUTUBE_MIN_START_BUDGET_MS }

/**
 * Whether a claimed post should be deferred (not published) given remaining run budget.
 * YouTube needs reserve + margin; other platforms keep the short floor.
 */
export function shouldDeferClaimedPost(
  platform: string | null | undefined,
  remainingMs: number,
): boolean {
  if (platform === 'youtube') return remainingMs < YOUTUBE_MIN_START_BUDGET_MS
  return remainingMs < NON_YOUTUBE_DEFER_FLOOR_MS
}

/**
 * Per-post YouTube budget from remaining run time. Caller must only invoke when
 * `!shouldDeferClaimedPost('youtube', remainingMs)` so the result is >= min start.
 */
export function youtubeBudgetForRemaining(remainingMs: number): number {
  const capped = Math.min(YOUTUBE_UPLOAD_BUDGET_MS, Math.max(0, remainingMs - 5_000))
  return Math.max(capped, YOUTUBE_MIN_START_BUDGET_MS)
}

/**
 * Patch for cron defer of a freshly claimed row (claim RPC already set status=publishing
 * and incremented publish_attempts). Restores scheduled + decrements attempts.
 */
export function deferredClaimResetPatch(publishAttempts: number | null | undefined) {
  return {
    status: 'scheduled' as const,
    publish_attempts: Math.max(0, (publishAttempts ?? 1) - 1),
  }
}
