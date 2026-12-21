import {
  type ApiHost,
  createStoryContainer,
  finalizeAlreadyPublishedContainer,
  InstagramContainerKeepError,
  isDefinitiveMetaClientError,
  isStoryVideoUrl,
  isTransientGraphFailure,
  publishStoryContainer,
  readContainerStatusCode,
  waitForStoryContainer,
} from './instagram'

/** Meta media containers expire after 24 h. We stop treating them as in-flight at 23 h. */
export const CONTAINER_TTL_MS = 23 * 60 * 60 * 1000
/** Hard bound: an unreadable container older than this cannot stay publishing. */
export const CONTAINER_HARD_TTL_MS = 24 * 60 * 60 * 1000

export type StoryPublishApi = { token: string; host: ApiHost; igUserId: string }

export type StoryAdvanceResult =
  | { state: 'published'; mediaId: string; permalink: string | null; containerId: string; created: boolean }
  | { state: 'in_progress'; containerId: string; created: boolean; video: boolean }

export type ExpiredContainerDecision = 'finalize' | 'expired' | 'unconfirmed' | 'resume' | 'keep_failed'

export function containerPastTtl(containerCreatedAt?: string | null, now = Date.now()) {
  if (!containerCreatedAt) return false
  const created = new Date(containerCreatedAt).getTime()
  return Number.isFinite(created) && now - created > CONTAINER_TTL_MS
}

export function containerPastHardTtl(containerCreatedAt?: string | null, now = Date.now()) {
  if (!containerCreatedAt) return false
  const created = new Date(containerCreatedAt).getTime()
  return Number.isFinite(created) && now - created > CONTAINER_HARD_TTL_MS
}

/**
 * After the 23 h TTL: PUBLISHED or a stored media id finalizes; confirmed ERROR/EXPIRED may
 * clear the container. FINISHED/IN_PROGRESS resume the same container before 24 h. Anything
 * else that cannot be confirmed (token errors, code 100, unreadable past 24 h) is keep_failed
 * so retry never creates a second Story/Reel.
 */
export async function decideExpiredContainer(input: {
  api: { token: string; host: ApiHost }
  containerId: string
  containerCreatedAt?: string | null
  publishedMediaId?: string | null
}): Promise<ExpiredContainerDecision> {
  let status: string | undefined
  let readError: unknown
  try {
    status = await readContainerStatusCode(input.api, input.containerId)
  } catch (cause) {
    readError = cause
  }
  if (status === 'PUBLISHED' || input.publishedMediaId) return 'finalize'
  if (status === 'ERROR' || status === 'EXPIRED') return 'expired'
  if (readError) {
    if (isTransientGraphFailure(readError) && !containerPastHardTtl(input.containerCreatedAt)) return 'unconfirmed'
    return 'keep_failed'
  }
  if (!status) {
    if (!containerPastHardTtl(input.containerCreatedAt)) return 'unconfirmed'
    return 'keep_failed'
  }
  if (status === 'FINISHED' || status === 'IN_PROGRESS') {
    if (!containerPastHardTtl(input.containerCreatedAt)) return 'resume'
    return status === 'FINISHED' ? 'resume' : 'keep_failed'
  }
  return 'keep_failed'
}

export function throwKeepOrExpired(decision: ExpiredContainerDecision): void {
  if (decision === 'keep_failed') throw new InstagramContainerKeepError()
  if (decision === 'expired') {
    throw new Error('Instagram media container expired (ERROR or EXPIRED). Retry to upload again.')
  }
}

async function recoverPublishedStory(input: {
  api: StoryPublishApi
  containerId: string
  publishedMediaId?: string | null
  publishedPermalink?: string | null
  created: boolean
}): Promise<StoryAdvanceResult> {
  const published = await finalizeAlreadyPublishedContainer({
    token: input.api.token,
    host: input.api.host,
    publishedMediaId: input.publishedMediaId,
    publishedPermalink: input.publishedPermalink,
  })
  // Meta already published. A missing insights id must not hold the post in publishing.
  return { state: 'published', ...published, containerId: input.containerId, created: input.created }
}

function stopIfPastHardTtl(containerCreatedAt: string | null | undefined, created: boolean) {
  if (!created && containerPastHardTtl(containerCreatedAt)) throw new InstagramContainerKeepError()
}

/**
 * Creates a STORIES container if needed, polls status_code until FINISHED or the wait budget
 * runs out, then media_publish. Callers persist container_id so a later cron run can resume.
 * A container Meta already marked PUBLISHED is finalized without calling media_publish again.
 */
export async function advanceStoryPublish(input: {
  api: StoryPublishApi
  mediaUrl: string
  containerId?: string | null
  containerCreatedAt?: string | null
  publishedMediaId?: string | null
  publishedPermalink?: string | null
  waitMs: number
  onContainerCreated?: (containerId: string) => Promise<void>
  onMediaAccepted?: (media: { mediaId: string; permalink: string | null }) => Promise<void>
}): Promise<StoryAdvanceResult> {
  const mediaUrl = input.mediaUrl
  if (!mediaUrl) throw new Error('A story needs a photo or a video.')
  const video = isStoryVideoUrl(mediaUrl)
  let containerId = input.containerId ?? null
  let created = false
  if (containerId && containerPastTtl(input.containerCreatedAt)) {
    const decision = await decideExpiredContainer({
      api: { token: input.api.token, host: input.api.host },
      containerId,
      containerCreatedAt: input.containerCreatedAt,
      publishedMediaId: input.publishedMediaId,
    })
    if (decision === 'unconfirmed') return { state: 'in_progress', containerId, created, video }
    throwKeepOrExpired(decision)
    if (decision === 'finalize') {
      return recoverPublishedStory({
        api: input.api,
        containerId,
        publishedMediaId: input.publishedMediaId,
        publishedPermalink: input.publishedPermalink,
        created,
      })
    }
    // resume: same container, never create a new one while this id is stored.
  }
  if (!containerId) {
    containerId = await createStoryContainer({
      token: input.api.token,
      host: input.api.host,
      igUserId: input.api.igUserId,
      ...(video ? { videoUrl: mediaUrl } : { imageUrl: mediaUrl }),
    })
    created = true
    if (input.onContainerCreated) await input.onContainerCreated(containerId)
  }
  let state: Awaited<ReturnType<typeof waitForStoryContainer>>
  try {
    state = await waitForStoryContainer(
      { token: input.api.token, host: input.api.host },
      containerId,
      input.waitMs,
      video ? 5000 : 1500,
      video,
    )
  } catch (cause) {
    if (!created && isDefinitiveMetaClientError(cause)) throw new InstagramContainerKeepError()
    throw cause
  }
  if (state === 'in_progress') {
    stopIfPastHardTtl(input.containerCreatedAt, created)
    return { state: 'in_progress', containerId, created, video }
  }
  if (state === 'published') {
    return recoverPublishedStory({
      api: input.api,
      containerId,
      publishedMediaId: input.publishedMediaId,
      publishedPermalink: input.publishedPermalink,
      created,
    })
  }
  try {
    const published = await publishStoryContainer({
      token: input.api.token,
      host: input.api.host,
      igUserId: input.api.igUserId,
      containerId,
    })
    if (published.mediaId && input.onMediaAccepted) await input.onMediaAccepted(published)
    return { state: 'published', ...published, containerId, created }
  } catch (cause) {
    const status = await readContainerStatusCode(
      { token: input.api.token, host: input.api.host },
      containerId,
    ).catch(() => undefined)
    if (status === 'PUBLISHED') {
      return recoverPublishedStory({
        api: input.api,
        containerId,
        publishedMediaId: input.publishedMediaId,
        publishedPermalink: input.publishedPermalink,
        created,
      })
    }
    if (status === 'ERROR' || status === 'EXPIRED') throw cause
    // Unreadable, FINISHED, or IN_PROGRESS: media_publish may have landed. Keep the container.
    if (status == null || status === 'FINISHED' || status === 'IN_PROGRESS') {
      if (status != null && isDefinitiveMetaClientError(cause)) throw cause
      stopIfPastHardTtl(input.containerCreatedAt, created)
      return { state: 'in_progress', containerId, created, video }
    }
    throw cause
  }
}
