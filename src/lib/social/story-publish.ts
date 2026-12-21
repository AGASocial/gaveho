import {
  type ApiHost,
  createStoryContainer,
  finalizeAlreadyPublishedContainer,
  isDefinitiveMetaClientError,
  isStoryVideoUrl,
  publishStoryContainer,
  readContainerStatusCode,
  waitForStoryContainer,
} from './instagram'

/** Meta media containers expire after 24 h. */
export const CONTAINER_TTL_MS = 23 * 60 * 60 * 1000

export type StoryPublishApi = { token: string; host: ApiHost; igUserId: string }

export type StoryAdvanceResult =
  | { state: 'published'; mediaId: string; permalink: string | null; containerId: string; created: boolean }
  | { state: 'in_progress'; containerId: string; created: boolean; video: boolean }

export function containerPastTtl(containerCreatedAt?: string | null, now = Date.now()) {
  if (!containerCreatedAt) return false
  const created = new Date(containerCreatedAt).getTime()
  return Number.isFinite(created) && now - created > CONTAINER_TTL_MS
}

async function recoverPublishedStory(input: {
  api: StoryPublishApi
  containerId: string
  containerCreatedAt?: string | null
  publishedMediaId?: string | null
  publishedPermalink?: string | null
  created: boolean
  video: boolean
}): Promise<StoryAdvanceResult> {
  const published = await finalizeAlreadyPublishedContainer({
    token: input.api.token,
    host: input.api.host,
    igUserId: input.api.igUserId,
    containerId: input.containerId,
    kind: 'story',
    containerCreatedAt: input.containerCreatedAt,
    publishedMediaId: input.publishedMediaId,
    publishedPermalink: input.publishedPermalink,
  })
  // Insights need a media id. Retry the lookup until TTL, then accept a null id as last resort.
  if (!published.mediaId && !containerPastTtl(input.containerCreatedAt)) {
    return { state: 'in_progress', containerId: input.containerId, created: input.created, video: input.video }
  }
  return { state: 'published', ...published, containerId: input.containerId, created: input.created }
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
    const expiredStatus = await readContainerStatusCode(
      { token: input.api.token, host: input.api.host },
      containerId,
    ).catch(() => undefined)
    if (expiredStatus === 'PUBLISHED' || (expiredStatus == null && input.publishedMediaId)) {
      // Confirmed published, or media_publish already returned an id we stored.
    } else if (expiredStatus == null) {
      return { state: 'in_progress', containerId, created, video }
    } else {
      throw new Error('Instagram media container expired before the story finished processing. Retry to upload again.')
    }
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
  const state = await waitForStoryContainer(
    { token: input.api.token, host: input.api.host },
    containerId,
    input.waitMs,
    video ? 5000 : 1500,
    video,
  )
  if (state === 'in_progress') return { state: 'in_progress', containerId, created, video }
  if (state === 'published') {
    return recoverPublishedStory({
      api: input.api,
      containerId,
      containerCreatedAt: input.containerCreatedAt,
      publishedMediaId: input.publishedMediaId,
      publishedPermalink: input.publishedPermalink,
      created,
      video,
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
        containerCreatedAt: input.containerCreatedAt,
        publishedMediaId: input.publishedMediaId,
        publishedPermalink: input.publishedPermalink,
        created,
        video,
      })
    }
    if (status === 'ERROR' || status === 'EXPIRED') throw cause
    // Unreadable, FINISHED, or IN_PROGRESS: media_publish may have landed. Keep the container.
    if (status == null || status === 'FINISHED' || status === 'IN_PROGRESS') {
      if (status != null && isDefinitiveMetaClientError(cause)) throw cause
      return { state: 'in_progress', containerId, created, video }
    }
    throw cause
  }
}
