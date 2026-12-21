import {
  type ApiHost,
  createStoryContainer,
  isStoryVideoUrl,
  publishStoryContainer,
  waitForStoryContainer,
} from './instagram'

/** Meta media containers expire after 24 h. */
const CONTAINER_TTL_MS = 23 * 60 * 60 * 1000

export type StoryPublishApi = { token: string; host: ApiHost; igUserId: string }

export type StoryAdvanceResult =
  | { state: 'published'; mediaId: string; permalink: string | null; containerId: string; created: boolean }
  | { state: 'in_progress'; containerId: string; created: boolean; video: boolean }

/**
 * Creates a STORIES container if needed, polls status_code until FINISHED or the wait budget
 * runs out, then media_publish. Callers persist container_id so a later cron run can resume.
 */
export async function advanceStoryPublish(input: {
  api: StoryPublishApi
  mediaUrl: string
  containerId?: string | null
  containerCreatedAt?: string | null
  waitMs: number
  onContainerCreated?: (containerId: string) => Promise<void>
}): Promise<StoryAdvanceResult> {
  const mediaUrl = input.mediaUrl
  if (!mediaUrl) throw new Error('A story needs a photo or a video.')
  const video = isStoryVideoUrl(mediaUrl)
  let containerId = input.containerId ?? null
  let created = false
  if (containerId && input.containerCreatedAt && Date.now() - new Date(input.containerCreatedAt).getTime() > CONTAINER_TTL_MS) {
    throw new Error('Instagram media container expired before the story finished processing. Retry to upload again.')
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
  const published = await publishStoryContainer({
    token: input.api.token,
    host: input.api.host,
    igUserId: input.api.igUserId,
    containerId,
  })
  return { state: 'published', ...published, containerId, created }
}
