'use client'

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Film, Loader2, Sparkles, Trash2, Upload } from 'lucide-react'
import { prepareInstagramJpeg } from '@/lib/social/image-upload'
import { supabase } from '@/lib/supabase'
import { PostPreviewDialog } from './post-preview-dialog'

type Account = {
  id: string
  platform: string
  api_host: 'instagram' | 'facebook'
  label: string
  username: string | null
  caption_voice: string | null
  token_expires_at: string | null
  is_active: boolean
}
type Post = {
  id: string
  caption: string
  media_urls: string[]
  media_type?: 'image' | 'reel' | 'story'
  cover_url?: string | null
  status: 'draft' | 'scheduled' | 'publishing' | 'published' | 'failed'
  scheduled_at: string | null
  published_at: string | null
  published_permalink: string | null
  error: string | null
  created_at: string
  account: { label: string; username: string | null } | null
  platform?: string
  tiktok_options?: { mode?: 'draft' | 'direct'; delivery?: 'inbox' } | null
}
type Media = { mediaUrl: string; mediaPath: string }
type VideoMedia = Media & { info: { durationSeconds: number; width: number; height: number; sizeBytes: number; warnings: string[] } }
const MAX_VIDEO_BYTES = 300 * 1024 * 1024
const MAX_STORY_VIDEO_BYTES = 100 * 1024 * 1024

const statusColor: Record<Post['status'], string> = {
  draft: 'bg-zinc-600',
  scheduled: 'bg-blue-600',
  publishing: 'bg-yellow-600',
  published: 'bg-green-600',
  failed: 'bg-red-600',
}

async function json<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `Request failed (${res.status})`)
  return data as T
}

const TIKTOK_MODES = [
  ['draft', 'Borrador en bandeja de TikTok (lo publicas desde la app)'],
  ['direct', 'Publicación directa'],
] as const

const TIKTOK_PRIVACY = [
  ['SELF_ONLY', 'Only me (required until the TikTok app is audited)'],
  ['MUTUAL_FOLLOW_FRIENDS', 'Friends'],
  ['FOLLOWER_OF_CREATOR', 'Followers'],
  ['PUBLIC_TO_EVERYONE', 'Everyone'],
] as const

export function SocialPublisher() {
  const [accounts, setAccounts] = useState<Account[]>([])
  const [posts, setPosts] = useState<Post[]>([])
  const [accountId, setAccountId] = useState('')
  const [media, setMedia] = useState<Media[]>([])
  const [postType, setPostType] = useState<'image' | 'reel' | 'story'>('image')
  const [storyKind, setStoryKind] = useState<'photo' | 'video'>('photo')
  const [video, setVideo] = useState<VideoMedia | null>(null)
  const [cover, setCover] = useState<Media | null>(null)
  const [thumbSeconds, setThumbSeconds] = useState('')
  const [shareToFeed, setShareToFeed] = useState(true)
  const [caption, setCaption] = useState('')
  const [preview, setPreview] = useState<Post | null>(null)
  const [hint, setHint] = useState('')
  const [language, setLanguage] = useState<'en' | 'es'>('en')
  const [scheduledAt, setScheduledAt] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [alsoIds, setAlsoIds] = useState<string[]>([])
  const [ttMode, setTtMode] = useState<'draft' | 'direct'>('draft')
  const [ttPrivacy, setTtPrivacy] = useState<string>('SELF_ONLY')
  const [ttOptions, setTtOptions] = useState<string[]>([])
  const [ttFlags, setTtFlags] = useState({ disable_comment: false, disable_duet: false, disable_stitch: false, is_aigc: false })

  const load = useCallback(async () => {
    try {
      const [a, p] = await Promise.all([
        fetch('/api/admin/social/accounts').then((r) => json<{ accounts: Account[] }>(r)),
        fetch('/api/admin/social/posts').then((r) => json<{ posts: Post[] }>(r)),
      ])
      setAccounts(a.accounts)
      setPosts(p.posts)
      setAccountId((cur) => cur || a.accounts.find((x) => x.is_active)?.id || '')
    } catch (e) {
      setMessage(e instanceof Error ? e.message : 'Load failed')
    }
  }, [])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial data load
    void load()
  }, [load])

  async function run(key: string, fn: () => Promise<void>) {
    setBusy(key)
    setMessage(null)
    try {
      await fn()
    } catch (e) {
      setMessage(e instanceof Error ? e.message : 'Something went wrong')
    } finally {
      setBusy(null)
    }
  }

  const onFiles = (files: FileList | null) =>
    run('upload', async () => {
      const room = postType === 'story' ? Math.max(0, 1 - media.length) : 10 - media.length
      for (const file of Array.from(files ?? []).slice(0, room)) {
        const body = new FormData()
        body.set('image', await prepareInstagramJpeg(file))
        const uploaded = await json<Media>(await fetch('/api/admin/social/upload', { method: 'POST', body }))
        setMedia((m) => [...m, uploaded])
      }
    })

  // Videos go browser → Supabase Storage via a signed upload URL (too big for a function body), then get verified.
  const onVideo = (file: File | undefined) =>
    run('video', async () => {
      if (!file) return
      if (!['video/mp4', 'video/quicktime'].includes(file.type)) throw new Error('Videos must be MP4 or MOV.')
      const storyVideo = postType === 'story'
      const maxBytes = storyVideo ? MAX_STORY_VIDEO_BYTES : MAX_VIDEO_BYTES
      if (file.size > maxBytes) throw new Error(storyVideo ? 'Story videos must be 100 MB or smaller.' : 'Video must be 300 MB or smaller.')
      const post = (body: object) =>
        fetch('/api/admin/social/upload-video', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      const signed = await json<{ path: string; token: string }>(await post({ action: 'sign', contentType: file.type, size: file.size, kind: storyVideo ? 'story' : 'reel' }))
      const { error } = await supabase().storage.from('gaveho-social').uploadToSignedUrl(signed.path, signed.token, file, { contentType: file.type })
      if (error) throw new Error(`Upload failed: ${error.message}`)
      setVideo(await json<VideoMedia>(await post({ action: 'verify', path: signed.path, kind: storyVideo ? 'story' : 'reel' })))
    })

  const onCover = (file: File | undefined) =>
    run('cover', async () => {
      if (!file) return
      const body = new FormData()
      body.set('image', await prepareInstagramJpeg(file))
      setCover(await json<Media>(await fetch('/api/admin/social/upload', { method: 'POST', body })))
    })

  const platformOf = (id: string) => accounts.find((a) => a.id === id)?.platform
  const primaryTikTok = platformOf(accountId) === 'tiktok'
  const primaryYouTube = platformOf(accountId) === 'youtube'
  const isStory = postType === 'story' && !primaryTikTok && !primaryYouTube
  const isReel = !isStory && (postType === 'reel' || primaryTikTok || primaryYouTube)
  const targets = [accountId, ...alsoIds.filter((id) => id !== accountId)]
  const hasTikTok = targets.some((id) => platformOf(id) === 'tiktok')
  const hasYouTube = targets.some((id) => platformOf(id) === 'youtube')
  const tiktokTarget = targets.find((id) => platformOf(id) === 'tiktok')

  // Load the TikTok creator's allowed privacy levels when a TikTok account is targeted.
  useEffect(() => {
    if (!tiktokTarget) return
    let cancelled = false
    fetch(`/api/admin/social/tiktok/creator-info?accountId=${tiktokTarget}`)
      .then((r) => json<{ creator: { privacy_level_options: string[] } }>(r))
      .then((r) => {
        if (cancelled) return
        setTtOptions(r.creator.privacy_level_options)
        setTtPrivacy((cur) => (r.creator.privacy_level_options.includes(cur) ? cur : r.creator.privacy_level_options.includes('SELF_ONLY') ? 'SELF_ONLY' : r.creator.privacy_level_options[0] ?? cur))
      })
      .catch(() => !cancelled && setTtOptions([]))
    return () => {
      cancelled = true
    }
  }, [tiktokTarget])
  const hasMedia = isReel || (isStory && storyKind === 'video') ? !!video : media.length > 0
  const captionSource = isReel || (isStory && storyKind === 'video') ? cover ?? media[0] : media[0]

  const genCaption = () =>
    run('caption', async () => {
      if (!captionSource) throw new Error(isReel ? 'Add a cover image to generate a caption.' : 'Upload an image first.')
      const r = await json<{ caption: string }>(
        await fetch('/api/admin/social/caption', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mediaPath: captionSource.mediaPath, hint, language, accountId }),
        })
      )
      setCaption(r.caption)
    })

  const submit = (mode: 'draft' | 'schedule' | 'now') =>
    run(mode, async () => {
      const names = targets.map((id) => accounts.find((a) => a.id === id)).map((a) => (a ? `${a.platform} @${a.username ?? a.label}` : '?'))
      if (mode === 'now' && !confirm(`Publish now to ${names.join(' and ')}?`)) return
      const res = await json<{ result?: { status: string; message?: string } }>(
        await fetch('/api/admin/social/posts', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            accountId,
            caption,
            mediaType: isStory ? 'story' : isReel ? 'reel' : 'image',
            ...(isReel && alsoIds.length ? { alsoAccountIds: alsoIds.filter((id) => id !== accountId) } : {}),
            ...(hasTikTok
              ? {
                  tiktok: {
                    mode: ttMode,
                    // Drafts go to the TikTok inbox without post_info: privacy and interactions are set in the app.
                    ...(ttMode === 'direct' ? { privacy_level: ttPrivacy, ...ttFlags, ...(video ? { video_duration_sec: video.info.durationSeconds } : {}) } : {}),
                  },
                }
              : {}),
            mediaUrls: isReel || (isStory && storyKind === 'video') ? (video ? [video.mediaUrl] : []) : media.slice(0, isStory ? 1 : media.length).map((m) => m.mediaUrl),
            ...(isReel
              ? { coverUrl: cover?.mediaUrl ?? null, thumbOffset: thumbSeconds ? Math.round(Number(thumbSeconds) * 1000) : null, shareToFeed }
              : {}),
            mode,
            scheduledAt: mode === 'schedule' && scheduledAt ? new Date(scheduledAt).toISOString() : null,
          }),
        })
      )
      setMedia([])
      setVideo(null)
      setCover(null)
      setThumbSeconds('')
      setShareToFeed(true)
      setAlsoIds([])
      setCaption('')
      setHint('')
      setScheduledAt('')
      setMessage(res.result?.status === 'publishing' ? res.result.message ?? 'Processing…' : mode === 'now' ? 'Published.' : mode === 'schedule' ? 'Scheduled.' : 'Draft saved.')
      await load()
    })

  const publishExisting = (id: string) =>
    run(`pub-${id}`, async () => {
      if (!confirm('Publish this post now?')) return
      const r = await json<{ status?: string; message?: string }>(await fetch(`/api/admin/social/posts/${id}/publish`, { method: 'POST' }))
      if (r.status === 'publishing') setMessage(r.message ?? 'The platform is still processing the video.')
      await load()
    })

  const removePost = (id: string) =>
    run(`del-${id}`, async () => {
      if (!confirm('Delete this post?')) return
      await json(await fetch(`/api/admin/social/posts?id=${id}`, { method: 'DELETE' }))
      await load()
    })

  const activeAccounts = accounts.filter((a) => a.is_active)

  return (
    <div className="space-y-6">
      {message ? <p className="text-sm border border-border rounded p-3">{message}</p> : null}

      {accounts.length === 0 ? (
        <p className="text-sm border border-border rounded p-3 text-muted-foreground">
          No hay cuentas conectadas.{' '}
          <Link href="/admin/social/settings" className="text-green-500 underline hover:no-underline">
            Ir a Configuración
          </Link>{' '}
          para agregar Instagram, TikTok o YouTube.
        </p>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Compose</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-1">
            <Label htmlFor="account">Account</Label>
            <select
              id="account"
              className="w-full bg-background border border-border rounded px-3 py-2 text-sm"
              value={accountId}
              onChange={(e) => setAccountId(e.target.value)}
            >
              <option value="">— pick an account —</option>
              {activeAccounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label} (@{a.username})
                </option>
              ))}
            </select>
          </div>

          <div className="flex gap-2" role="radiogroup" aria-label="post type">
            {(['image', 'reel', 'story'] as const).map((t) => (
              <Button
                key={t}
                type="button"
                size="sm"
                variant={t === 'story' ? (isStory ? 'default' : 'outline') : t === 'reel' ? (isReel ? 'default' : 'outline') : !isReel && !isStory ? 'default' : 'outline'}
                disabled={(t === 'image' || t === 'story') && (primaryTikTok || primaryYouTube)}
                onClick={() => {
                  setPostType(t)
                  if (t !== 'reel') setAlsoIds([])
                  if (t === 'story') {
                    setMedia((m) => m.slice(0, 1))
                    setVideo((v) =>
                      v &&
                      v.info.durationSeconds >= 3 &&
                      v.info.durationSeconds <= 60 &&
                      v.info.sizeBytes <= MAX_STORY_VIDEO_BYTES
                        ? v
                        : null,
                    )
                  }
                }}
              >
                {t === 'image' ? 'Image / carousel' : t === 'story' ? 'Story' : primaryTikTok || primaryYouTube ? 'Video' : 'Reel'}
              </Button>
            ))}
          </div>

          {isStory ? (
            <div className="space-y-3">
              <div className="flex gap-2" role="radiogroup" aria-label="story media">
                {(['photo', 'video'] as const).map((k) => (
                  <Button
                    key={k}
                    type="button"
                    size="sm"
                    variant={storyKind === k ? 'default' : 'outline'}
                    onClick={() => {
                      setStoryKind(k)
                      if (k === 'video') {
                        setVideo((v) =>
                          v &&
                          v.info.durationSeconds >= 3 &&
                          v.info.durationSeconds <= 60 &&
                          v.info.sizeBytes <= MAX_STORY_VIDEO_BYTES
                            ? v
                            : null,
                        )
                      }
                    }}
                  >
                    {k === 'photo' ? 'Photo' : 'Video'}
                  </Button>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">
                Instagram Stories last 24 hours. Caption is optional (Meta ignores it). Requires a Business/professional account. Stickers and links are not supported via the API. 9:16 recommended.
              </p>
              {storyKind === 'video' ? (
                <div className="space-y-2">
                  <Label>Video (MP4/MOV, 3–60 s, ≤ 100 MB, 9:16 recommended)</Label>
                  {video ? (
                    <div className="flex gap-3 items-start">
                      <video src={video.mediaUrl} controls muted className="h-48 rounded border border-border" />
                      <div className="text-xs space-y-1">
                        <p>
                          {video.info.durationSeconds.toFixed(1)} s · {video.info.width}×{video.info.height} · {(video.info.sizeBytes / 1024 / 1024).toFixed(1)} MB
                        </p>
                        {video.info.warnings.map((w) => (
                          <p key={w} className="text-yellow-500">{w}</p>
                        ))}
                        <Button size="sm" variant="ghost" onClick={() => setVideo(null)}>
                          <Trash2 className="h-3 w-3" /> remove
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <label className="h-24 w-40 flex flex-col items-center justify-center border border-dashed border-border rounded cursor-pointer text-xs text-muted-foreground">
                      {busy === 'video' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Film className="h-4 w-4" />}
                      {busy === 'video' ? 'uploading…' : 'add video'}
                      <input type="file" accept="video/mp4,video/quicktime" className="hidden" onChange={(e) => onVideo(e.target.files?.[0])} />
                    </label>
                  )}
                </div>
              ) : (
                <div className="space-y-2">
                  <Label>Photo (single JPEG, 9:16 recommended)</Label>
                  <div className="flex flex-wrap gap-2">
                    {media.slice(0, 1).map((m) => (
                      <div key={m.mediaPath} className="relative">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={m.mediaUrl} alt="story" className="h-24 w-16 object-cover rounded border border-border" />
                        <button
                          type="button"
                          className="absolute top-1 right-1 bg-black/70 rounded p-1"
                          onClick={() => setMedia([])}
                          aria-label="remove"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                    {media.length < 1 ? (
                      <label className="h-24 w-16 flex flex-col items-center justify-center border border-dashed border-border rounded cursor-pointer text-xs text-muted-foreground">
                        {busy === 'upload' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
                        add
                        <input
                          type="file"
                          accept="image/*"
                          className="hidden"
                          onChange={(e) => {
                            const files = e.target.files
                            if (!files?.length) return
                            const dt = new DataTransfer()
                            dt.items.add(files[0])
                            onFiles(dt.files)
                          }}
                        />
                      </label>
                    ) : null}
                  </div>
                </div>
              )}
            </div>
          ) : isReel ? (
            <div className="space-y-3">
              <div className="space-y-2">
                <Label>Video (MP4/MOV, 3 s–15 min, ≤ 300 MB, 9:16 recommended)</Label>
                {video ? (
                  <div className="flex gap-3 items-start">
                    <video src={video.mediaUrl} controls muted className="h-48 rounded border border-border" />
                    <div className="text-xs space-y-1">
                      <p>
                        {video.info.durationSeconds.toFixed(1)} s · {video.info.width}×{video.info.height} · {(video.info.sizeBytes / 1024 / 1024).toFixed(1)} MB
                      </p>
                      {video.info.warnings.map((w) => (
                        <p key={w} className="text-yellow-500">{w}</p>
                      ))}
                      <Button size="sm" variant="ghost" onClick={() => setVideo(null)}>
                        <Trash2 className="h-3 w-3" /> remove
                      </Button>
                    </div>
                  </div>
                ) : (
                  <label className="h-24 w-40 flex flex-col items-center justify-center border border-dashed border-border rounded cursor-pointer text-xs text-muted-foreground">
                    {busy === 'video' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Film className="h-4 w-4" />}
                    {busy === 'video' ? 'uploading…' : 'add video'}
                    <input type="file" accept="video/mp4,video/quicktime" className="hidden" onChange={(e) => onVideo(e.target.files?.[0])} />
                  </label>
                )}
              </div>
              <div className="flex flex-wrap gap-4 items-end">
                <div className="space-y-1">
                  <Label>Cover image (optional)</Label>
                  {cover ? (
                    <div className="relative">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={cover.mediaUrl} alt="cover" className="h-24 w-16 object-cover rounded border border-border" />
                      <button type="button" className="absolute top-1 right-1 bg-black/70 rounded p-1" onClick={() => setCover(null)} aria-label="remove cover">
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  ) : (
                    <label className="h-24 w-16 flex flex-col items-center justify-center border border-dashed border-border rounded cursor-pointer text-xs text-muted-foreground">
                      {busy === 'cover' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
                      <input type="file" accept="image/*" className="hidden" onChange={(e) => onCover(e.target.files?.[0])} />
                    </label>
                  )}
                </div>
                <div className="space-y-1">
                  <Label htmlFor="thumb">Thumbnail at (seconds, if no cover)</Label>
                  <Input id="thumb" type="number" min={0} step={0.1} className="w-32" value={thumbSeconds} disabled={!!cover} onChange={(e) => setThumbSeconds(e.target.value)} />
                </div>
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={shareToFeed} onChange={(e) => setShareToFeed(e.target.checked)} /> Also share to feed
                </label>
              </div>
              {activeAccounts.filter((a) => a.id !== accountId).length ? (
                <div className="space-y-1">
                  <Label>Also post this video to</Label>
                  <div className="flex flex-wrap gap-4">
                    {activeAccounts
                      .filter((a) => a.id !== accountId)
                      .map((a) => (
                        <label key={a.id} className="flex items-center gap-2 text-sm">
                          <input
                            type="checkbox"
                            checked={alsoIds.includes(a.id)}
                            onChange={(e) => setAlsoIds((cur) => (e.target.checked ? [...cur, a.id] : cur.filter((x) => x !== a.id)))}
                          />
                          {a.platform} · {a.label} (@{a.username})
                        </label>
                      ))}
                  </div>
                </div>
              ) : null}
              {hasYouTube ? (
                <div className="space-y-2 border border-border rounded p-3">
                  <p className="text-sm font-semibold">YouTube</p>
                  <p className="text-xs text-muted-foreground">
                    Las subidas van como privadas hasta que Google audite el proyecto de la API. Título = primera línea del caption (o
                    campo youtube.title vía agent API).
                  </p>
                </div>
              ) : null}
              {hasTikTok ? (
                <div className="space-y-2 border border-border rounded p-3">
                  <p className="text-sm font-semibold">TikTok</p>
                  <div className="space-y-1">
                    <Label htmlFor="tt-mode">Modo TikTok</Label>
                    <select id="tt-mode" className="bg-background border border-border rounded px-3 py-2 text-sm" value={ttMode} onChange={(e) => setTtMode(e.target.value as 'draft' | 'direct')}>
                      {TIKTOK_MODES.map(([v, label]) => (
                        <option key={v} value={v}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </div>
                  {ttMode === 'draft' ? (
                    <p className="text-xs text-muted-foreground">
                      El video llega a la bandeja/notificaciones de TikTok; ahí eliges la descripción, la privacidad y publicas desde la app.
                    </p>
                  ) : (
                    <>
                      <div className="space-y-1">
                        <Label htmlFor="tt-privacy">Who can view</Label>
                        <select id="tt-privacy" className="bg-background border border-border rounded px-3 py-2 text-sm" value={ttPrivacy} onChange={(e) => setTtPrivacy(e.target.value)}>
                          {TIKTOK_PRIVACY.filter(([v]) => !ttOptions.length || ttOptions.includes(v)).map(([v, label]) => (
                            <option key={v} value={v}>
                              {label}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="flex flex-wrap gap-4">
                        {(
                          [
                            ['disable_comment', 'Disable comments'],
                            ['disable_duet', 'Disable duet'],
                            ['disable_stitch', 'Disable stitch'],
                            ['is_aigc', 'AI-generated content'],
                          ] as const
                        ).map(([k, label]) => (
                          <label key={k} className="flex items-center gap-2 text-sm">
                            <input type="checkbox" checked={ttFlags[k]} onChange={(e) => setTtFlags((cur) => ({ ...cur, [k]: e.target.checked }))} /> {label}
                          </label>
                        ))}
                      </div>
                    </>
                  )}
                  <p className="text-xs text-muted-foreground">Cover images are Instagram-only; TikTok uses the thumbnail time.</p>
                </div>
              ) : null}
            </div>
          ) : (
          <div className="space-y-2">
            <Label>Images (1 = single post, 2–10 = carousel)</Label>
            <div className="flex flex-wrap gap-2">
              {media.map((m, i) => (
                <div key={m.mediaPath} className="relative">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={m.mediaUrl} alt={`upload ${i + 1}`} className="h-24 w-24 object-cover rounded border border-border" />
                  <button
                    type="button"
                    className="absolute top-1 right-1 bg-black/70 rounded p-1"
                    onClick={() => setMedia((all) => all.filter((x) => x.mediaPath !== m.mediaPath))}
                    aria-label="remove"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              ))}
              {media.length < 10 ? (
                <label className="h-24 w-24 flex flex-col items-center justify-center border border-dashed border-border rounded cursor-pointer text-xs text-muted-foreground">
                  {busy === 'upload' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
                  add
                  <input type="file" accept="image/*" multiple className="hidden" onChange={(e) => onFiles(e.target.files)} />
                </label>
              ) : null}
            </div>
          </div>
          )}

          <div className="grid gap-2 md:grid-cols-[1fr_auto_auto] items-end">
            <div className="space-y-1">
              <Label htmlFor="hint">Notes for AI caption (optional)</Label>
              <Input id="hint" value={hint} onChange={(e) => setHint(e.target.value)} placeholder="what's this about?" />
            </div>
            <select
              className="bg-background border border-border rounded px-3 py-2 text-sm"
              value={language}
              onChange={(e) => setLanguage(e.target.value as 'en' | 'es')}
              aria-label="caption language"
            >
              <option value="en">EN</option>
              <option value="es">ES</option>
            </select>
            <Button variant="outline" onClick={genCaption} disabled={busy !== null || !captionSource}>
              {busy === 'caption' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />} AI caption
            </Button>
          </div>

          <div className="space-y-1">
            <Label htmlFor="caption">Caption ({caption.length}/2200){isStory ? ' — optional for Stories' : ''}</Label>
            <Textarea id="caption" rows={8} maxLength={2200} value={caption} onChange={(e) => setCaption(e.target.value)} />
          </div>

          <div className="flex flex-wrap gap-2 items-end">
            <Button variant="outline" onClick={() => submit('draft')} disabled={busy !== null || !accountId || !hasMedia}>
              Save draft
            </Button>
            <div className="space-y-1">
              <Label htmlFor="when">Schedule for (your local time)</Label>
              <Input id="when" type="datetime-local" value={scheduledAt} onChange={(e) => setScheduledAt(e.target.value)} />
            </div>
            <Button variant="outline" onClick={() => submit('schedule')} disabled={busy !== null || !accountId || !hasMedia || !scheduledAt}>
              Schedule
            </Button>
            <Button onClick={() => submit('now')} disabled={busy !== null || !accountId || !hasMedia || (!isStory && !caption.trim())}>
              {busy === 'now' ? <Loader2 className="h-4 w-4 animate-spin" /> : null} Publish now
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Posts</CardTitle>
        </CardHeader>
        <CardContent>
          {posts.length === 0 ? <p className="text-sm text-muted-foreground">No posts yet.</p> : null}
          <ul className="space-y-3">
            {posts.map((p) => (
              <li key={p.id} className="flex gap-3 border-b border-border pb-3">
                <button
                  type="button"
                  onClick={() => setPreview(p)}
                  aria-label="Preview post"
                  className="shrink-0 rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
                >
                  {(p.media_type === 'reel' || (p.media_type === 'story' && /\.(mp4|mov)(?:$|[?#])/i.test(p.media_urls[0] ?? ''))) && !p.cover_url ? (
                    <video src={p.media_urls[0]} muted preload="metadata" className="h-16 w-16 object-cover rounded" />
                  ) : (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={p.media_type === 'reel' ? p.cover_url! : p.media_urls[0]} alt="" className="h-16 w-16 object-cover rounded" />
                  )}
                </button>
                <div className="flex-1 min-w-0 text-sm space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge className={statusColor[p.status]}>{p.status}</Badge>
                    {p.platform ? <Badge variant="outline">{p.platform}</Badge> : null}
                    {p.platform === 'tiktok' && p.tiktok_options?.delivery === 'inbox' ? <Badge className="bg-pink-600">En la bandeja de TikTok</Badge> : null}
                    {p.media_type === 'reel' ? <Badge className="bg-purple-600">{p.platform === 'youtube' ? 'video' : 'reel'}</Badge> : null}
                    {p.media_type === 'story' ? <Badge className="bg-fuchsia-600">Story</Badge> : null}
                    <span className="text-muted-foreground">{p.account?.label}</span>
                    {p.media_urls.length > 1 ? <span className="text-muted-foreground">{p.media_urls.length} images</span> : null}
                    {p.scheduled_at && p.status === 'scheduled' ? (
                      <span className="text-muted-foreground">→ {new Date(p.scheduled_at).toLocaleString()}</span>
                    ) : null}
                    {p.published_permalink ? (
                      <a href={p.published_permalink} target="_blank" rel="noreferrer" className="underline">
                        view
                      </a>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    onClick={() => setPreview(p)}
                    className="block w-full truncate text-left hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    {p.caption || <em className="text-muted-foreground">no caption</em>}
                  </button>
                  {p.error ? <p className="text-red-500 text-xs">{p.error}</p> : null}
                </div>
                {['draft', 'scheduled', 'failed'].includes(p.status) ? (
                  <div className="flex flex-col gap-1">
                    <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => publishExisting(p.id)}>
                      {p.status === 'failed' ? 'retry' : 'publish now'}
                    </Button>
                    <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => removePost(p.id)}>
                      delete
                    </Button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
          <PostPreviewDialog key={preview?.id ?? 'none'} post={preview} statusClass={preview ? statusColor[preview.status] : ''} onClose={() => setPreview(null)} />
        </CardContent>
      </Card>
    </div>
  )
}
