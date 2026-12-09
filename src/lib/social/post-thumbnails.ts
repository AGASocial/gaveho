/**
 * Client-safe helpers for Rendimiento / insights reel thumbnails.
 * Do not import server modules (supabase, sharp, safe-fetch) here.
 */

/** Cap when copying Instagram Graph thumbnail_url into Storage. */
export const MAX_THUMBNAIL_BYTES = 5 * 1024 * 1024

/** Soft cap per account per sync run (time budget + Meta quota). */
export const MAX_THUMBNAIL_BACKFILL_PER_ACCOUNT = 40

/** Storage object prefix — must NOT be under agent/ (orphan cleanup deletes agent/). */
export const THUMBNAIL_STORAGE_PREFIX = 'thumbnails/'

const VIDEO_EXT_RE = /\.(mp4|mov|webm|m4v)(?:$|[?#])/i

/** True when the URL path looks like a video file (never safe for <img src>). */
export function isVideoMediaUrl(url: string | null | undefined): boolean {
  if (!url || typeof url !== 'string') return false
  const trimmed = url.trim()
  if (!trimmed) return false
  try {
    const path = new URL(trimmed).pathname
    return VIDEO_EXT_RE.test(path)
  } catch {
    return VIDEO_EXT_RE.test(trimmed)
  }
}

/** True for image/* content types (parameter-stripped, lowercased). */
export function isAcceptableThumbnailContentType(contentType: string | null | undefined): boolean {
  if (!contentType) return false
  const ct = contentType.split(';')[0].trim().toLowerCase()
  return ct.startsWith('image/')
}

/**
 * Stable Storage path for a post's Instagram thumbnail JPEG.
 * Format: thumbnails/<post_id>.jpg (uuid post ids from gaveho_social_posts).
 */
export function thumbnailStoragePath(postId: string): string {
  const id = postId.trim().toLowerCase()
  if (!id) throw new Error('post id required')
  return `${THUMBNAIL_STORAGE_PREFIX}${id}.jpg`
}

/** True when a storage object path is under the thumbnails/ prefix (not agent/). */
export function isThumbnailStoragePath(path: string | null | undefined): boolean {
  if (!path) return false
  return path.replace(/^\/+/, '').toLowerCase().startsWith(THUMBNAIL_STORAGE_PREFIX)
}

export type RendimientoThumbInput = {
  media_type: string
  media_urls: string[]
  cover_url: string | null
  thumbnail_url: string | null
}

export type RendimientoThumbChoice = {
  /** Prefer <img> when kind=image; <video> when kind=video; placeholder when none. */
  kind: 'image' | 'video' | 'none'
  /** HTTPS candidate for <img> (never a video URL) or <video src> when kind=video. */
  url: string | null
  /** First video media URL for client first-frame fallback after image onError. */
  videoUrl: string | null
}

function firstNonVideoUrl(urls: string[]): string | null {
  for (const u of urls ?? []) {
    if (u && !isVideoMediaUrl(u)) return u
  }
  return null
}

function firstVideoUrl(urls: string[]): string | null {
  for (const u of urls ?? []) {
    if (u && isVideoMediaUrl(u)) return u
  }
  return null
}

/**
 * Choose how to render the Miniatura cell.
 * Images/carousels → first image media URL.
 * Reels → cover_url, else stored thumbnail_url, else video first-frame fallback.
 * Never returns a .mp4/.mov URL as kind=image.
 */
export function selectRendimientoThumb(p: RendimientoThumbInput): RendimientoThumbChoice {
  const videoUrl = firstVideoUrl(p.media_urls ?? [])
  if (p.media_type === 'reel') {
    for (const candidate of [p.cover_url, p.thumbnail_url]) {
      if (candidate && !isVideoMediaUrl(candidate)) {
        return { kind: 'image', url: candidate, videoUrl }
      }
    }
    if (videoUrl) return { kind: 'video', url: videoUrl, videoUrl }
    return { kind: 'none', url: null, videoUrl: null }
  }
  const imageUrl = firstNonVideoUrl(p.media_urls ?? [])
  if (imageUrl) return { kind: 'image', url: imageUrl, videoUrl: null }
  return { kind: 'none', url: null, videoUrl: null }
}

export type ThumbnailBackfillPost = {
  id: string
  platform: string
  media_type: string
  published_media_id: string | null
  published_at: string | null
  thumbnail_url: string | null
}

/**
 * Published Instagram reels missing a stored thumbnail, newest first, capped.
 * Independent of insights snapshot presence (backfill even when snapshots exist).
 */
export function selectPostsForThumbnailBackfill(
  posts: ThumbnailBackfillPost[],
  maxPosts: number = MAX_THUMBNAIL_BACKFILL_PER_ACCOUNT,
): ThumbnailBackfillPost[] {
  const eligible = posts.filter(
    (p) =>
      p.platform === 'instagram' &&
      p.media_type === 'reel' &&
      !!p.published_media_id &&
      !p.thumbnail_url,
  )
  eligible.sort((a, b) => {
    const ta = a.published_at ? new Date(a.published_at).getTime() : 0
    const tb = b.published_at ? new Date(b.published_at).getTime() : 0
    return tb - ta
  })
  return eligible.slice(0, Math.max(0, maxPosts))
}
