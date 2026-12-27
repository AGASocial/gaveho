'use client'

import { Fragment, useEffect, useMemo, useRef, useState, useTransition, type ReactNode } from 'react'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Loader2, RefreshCw, ExternalLink, ChevronDown, ChevronRight, ImageOff } from 'lucide-react'
import { isHttpsUrl, isSafeHttpUrl } from '@/lib/blog/sanitize'
import { selectRendimientoThumb } from '@/lib/social/post-thumbnails'
import { RendimientoPlaybook } from '@/components/admin/rendimiento-playbook'
import {
  aggregateByProducer,
  aggregateStoryWorkingGroups,
  aggregateWorkingGroups,
  chicagoDateKey,
  compareNullableNumber,
  displayMediaType,
  formatChicago,
  formatWatchSeconds,
  isFeedRendimientoPost,
  isStoryRendimientoPost,
  storyCaptureState,
  storyStatusLabel,
  type InsightSnapshot,
  type RendimientoPayload,
  type RendimientoPost,
  type WorkingGroupBy,
} from '@/lib/social/rendimiento-shared'

const KNOWN_META_KEYS = new Set([
  'topic',
  'category',
  'style',
  'hook',
  'script',
  'cta',
  'duration_sec',
  'voice',
  'music_style',
  'producer',
  'series',
  'tags',
  'sources',
  'notes',
])

type SortKey =
  | 'published_at'
  | 'views'
  | 'reach'
  | 'likes'
  | 'comments'
  | 'saved'
  | 'shares'
  | 'avg_watch_time_ms'
  | 'captured_at'

function SafeExternalLink({ href, children }: { href: string; children: ReactNode }) {
  if (!isSafeHttpUrl(href)) {
    return <span className="text-muted-foreground">{children}</span>
  }
  return (
    <a href={href} target="_blank" rel="noreferrer" className="text-green-500 hover:underline inline-flex items-center gap-0.5">
      {children}
    </a>
  )
}

function Sparkline({ values }: { values: number[] }) {
  if (values.length < 2) {
    return <span className="text-xs text-muted-foreground">Sin historial</span>
  }
  const w = 120
  const h = 32
  const min = Math.min(...values)
  const max = Math.max(...values)
  const span = max - min || 1
  const pts = values
    .map((v, i) => {
      const x = (i / (values.length - 1)) * w
      const y = h - ((v - min) / span) * (h - 4) - 2
      return `${x},${y}`
    })
    .join(' ')
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} className="text-green-500" aria-hidden>
      <polyline fill="none" stroke="currentColor" strokeWidth="1.5" points={pts} />
    </svg>
  )
}

function MetricCell({ value }: { value: number | null | undefined }) {
  if (value == null || !Number.isFinite(value)) return <span className="text-muted-foreground">—</span>
  return <span>{value.toLocaleString('es-MX')}</span>
}

function ThumbPlaceholder() {
  return (
    <span
      className="size-10 rounded bg-muted/60 text-muted-foreground inline-flex items-center justify-center"
      aria-hidden
    >
      <ImageOff className="size-3.5" />
    </span>
  )
}

/** Fall through to placeholder when iOS/Safari never paints a video frame. */
const VIDEO_FRAME_TIMEOUT_MS = 2000

/**
 * Miniatura cell: never puts .mp4/.mov into <img>.
 * Prefer stored thumbnail_url; video path uses preload=auto and times out to placeholder
 * if no frame arrives (iOS metadata/#t often stays blank without firing onError).
 */
function RendimientoThumb({
  post,
}: {
  post: Pick<RendimientoPost, 'media_type' | 'media_urls' | 'cover_url' | 'thumbnail_url'>
}) {
  const choice = selectRendimientoThumb(post)
  const imageUrl =
    choice.kind === 'image' && choice.url && isHttpsUrl(choice.url) ? choice.url : null
  const videoUrl =
    (choice.videoUrl && isHttpsUrl(choice.videoUrl) ? choice.videoUrl : null) ??
    (choice.kind === 'video' && choice.url && isHttpsUrl(choice.url) ? choice.url : null)

  const [phase, setPhase] = useState<'image' | 'video' | 'empty'>(() => {
    if (imageUrl) return 'image'
    if (videoUrl) return 'video'
    return 'empty'
  })
  const frameOkRef = useRef(false)

  useEffect(() => {
    if (phase !== 'video') return
    frameOkRef.current = false
    const timer = window.setTimeout(() => {
      if (!frameOkRef.current) setPhase('empty')
    }, VIDEO_FRAME_TIMEOUT_MS)
    return () => window.clearTimeout(timer)
  }, [phase, videoUrl])

  const noteVideoFrame = (el: HTMLVideoElement) => {
    if (el.videoWidth > 0) {
      frameOkRef.current = true
      return
    }
    setPhase('empty')
  }

  if (phase === 'image' && imageUrl) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={imageUrl}
        alt=""
        className="size-10 object-cover rounded"
        onError={() => setPhase(videoUrl ? 'video' : 'empty')}
      />
    )
  }
  if (phase === 'video' && videoUrl) {
    return (
      <video
        src={videoUrl}
        muted
        playsInline
        preload="auto"
        className="size-10 object-cover rounded bg-muted/40"
        onError={() => setPhase('empty')}
        onLoadedData={(e) => noteVideoFrame(e.currentTarget)}
        onSeeked={(e) => noteVideoFrame(e.currentTarget)}
        onLoadedMetadata={(e) => {
          const el = e.currentTarget
          try {
            if (el.currentTime < 0.05) el.currentTime = 0.1
          } catch {
            /* ignore seek failures */
          }
          // Some engines expose dimensions at metadata; others wait for loadeddata.
          if (el.videoWidth > 0) frameOkRef.current = true
        }}
      />
    )
  }
  return <ThumbPlaceholder />
}

function ExpandableText({ text, label }: { text: string; label: string }) {
  const [open, setOpen] = useState(false)
  if (!text) return <span className="text-muted-foreground">—</span>
  const short = text.length > 80 && !open
  return (
    <div className="max-w-xs">
      <p className="text-xs whitespace-pre-wrap">{short ? `${text.slice(0, 80)}…` : text}</p>
      {text.length > 80 && (
        <button type="button" className="text-xs text-green-500 hover:underline mt-0.5" onClick={() => setOpen((o) => !o)}>
          {open ? `Ocultar ${label}` : `Ver ${label}`}
        </button>
      )}
    </div>
  )
}

function formatEngagement(rate: number | null | undefined): string {
  if (rate == null) return '—'
  return `${(rate * 100).toFixed(1)}%`
}

function formatAvg(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return value.toLocaleString('es-MX', { maximumFractionDigits: 1 })
}

function StoryKpi({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <Card>
      <CardHeader className="pb-1">
        <CardTitle className="text-xs font-medium text-muted-foreground">{label}</CardTitle>
      </CardHeader>
      <CardContent>
        <p className="text-lg font-semibold tabular-nums">{value}</p>
        {hint && <p className="text-xs text-muted-foreground mt-0.5">{hint}</p>}
      </CardContent>
    </Card>
  )
}

function MetaBadge({ children }: { children: ReactNode }) {
  return (
    <Badge variant="secondary" className="text-[0.65rem] font-normal">
      {children}
    </Badge>
  )
}

function prettyMetaValue(v: unknown, max = 400): string {
  if (v == null) return '—'
  if (typeof v === 'string') return v.length > max ? `${v.slice(0, max)}…` : v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  try {
    const s = JSON.stringify(v, null, 2)
    return s.length > max ? `${s.slice(0, max)}…` : s
  } catch {
    return '—'
  }
}

function voiceLabel(voice: unknown): string | null {
  if (typeof voice === 'string' && voice.trim()) return voice
  if (voice && typeof voice === 'object' && !Array.isArray(voice)) {
    const v = voice as Record<string, unknown>
    const parts = [v.provider, v.voice_name, v.voice_id, v.model, v.speed]
      .filter((x) => x != null && String(x).trim())
      .map((x) => String(x))
    return parts.length ? parts.join(' · ') : prettyMetaValue(voice, 200)
  }
  return null
}

function ProductionDetailPanel({
  producer,
  agentKeyName,
  generationContext,
  metadata,
}: {
  producer: string | null | undefined
  agentKeyName: string | null | undefined
  generationContext: Record<string, unknown> | null | undefined
  metadata: Record<string, unknown> | null | undefined
}) {
  const ctx = generationContext && typeof generationContext === 'object' ? generationContext : null
  const imagePrompts = Array.isArray(ctx?.image_prompts)
    ? ctx!.image_prompts.filter((p): p is string => typeof p === 'string')
    : []
  const row = (label: string, value: ReactNode) => (
    <div className="grid grid-cols-[7.5rem_1fr] gap-2 text-xs py-0.5">
      <span className="text-muted-foreground">{label}</span>
      <div className="min-w-0 break-words whitespace-pre-wrap">{value}</div>
    </div>
  )
  const hasProduction =
    Boolean(producer) ||
    Boolean(agentKeyName) ||
    Boolean(ctx && Object.keys(ctx).length > 0)

  return (
    <div className="space-y-2 max-w-2xl">
      <p className="text-xs font-medium">Ver prompts / producción</p>
      <div className="flex flex-wrap gap-1 items-center">
        <MetaBadge>{producer?.trim() ? producer : 'sin etiqueta'}</MetaBadge>
        {agentKeyName && <span className="text-xs text-muted-foreground">{agentKeyName}</span>}
      </div>
      {!hasProduction && !metadata && (
        <p className="text-xs text-muted-foreground">Sin datos de producción.</p>
      )}
      {ctx && (
        <div className="space-y-1">
          {typeof ctx.hook_text === 'string' && row('Hook', ctx.hook_text)}
          {typeof ctx.cta_text === 'string' && row('CTA', ctx.cta_text)}
          {voiceLabel(ctx.voice) && row('Voz', voiceLabel(ctx.voice))}
          {(ctx.duration_sec != null || ctx.scene_count != null || ctx.words_per_sec != null) &&
            row(
              'Ritmo',
              [
                typeof ctx.duration_sec === 'number' ? `${ctx.duration_sec}s` : null,
                typeof ctx.scene_count === 'number' ? `${ctx.scene_count} escenas` : null,
                typeof ctx.words_per_sec === 'number' ? `${ctx.words_per_sec} pal/s` : null,
              ]
                .filter(Boolean)
                .join(' · ') || '—',
            )}
          {typeof ctx.visual_style === 'string' && row('Estilo visual', ctx.visual_style)}
          {typeof ctx.subtitle_style === 'string' && row('Subtítulos', ctx.subtitle_style)}
          {typeof ctx.model === 'string' && row('Modelo', ctx.model)}
          {typeof ctx.music_style === 'string' && row('Música', ctx.music_style)}
          {typeof ctx.script === 'string' && row('Script', ctx.script)}
          {typeof ctx.script_prompt === 'string' && row('Prompt script', ctx.script_prompt)}
          {imagePrompts.length > 0 &&
            row(
              'Prompts imagen',
              <ul className="list-disc list-inside space-y-0.5">
                {imagePrompts.map((p, i) => (
                  <li key={i}>{p}</li>
                ))}
              </ul>,
            )}
          {typeof ctx.notes === 'string' && row('Notas', ctx.notes)}
        </div>
      )}
      <MetadataDetailPanel metadata={metadata} />
    </div>
  )
}

function MetadataDetailPanel({
  metadata,
}: {
  metadata: Record<string, unknown> | null | undefined
}) {
  if (!metadata || Object.keys(metadata).length === 0) {
    return <p className="text-xs text-muted-foreground">Sin metadata de agente.</p>
  }
  const sources = Array.isArray(metadata.sources) ? metadata.sources : []
  const tags = Array.isArray(metadata.tags) ? metadata.tags.filter((t): t is string => typeof t === 'string') : []
  const extras = Object.entries(metadata).filter(([k]) => !KNOWN_META_KEYS.has(k))

  const row = (label: string, value: ReactNode) => (
    <div className="grid grid-cols-[7rem_1fr] gap-2 text-xs py-0.5">
      <span className="text-muted-foreground">{label}</span>
      <div className="min-w-0 break-words whitespace-pre-wrap">{value}</div>
    </div>
  )

  return (
    <div className="space-y-1 max-w-2xl">
      <p className="text-xs font-medium mb-1">Metadata del agente</p>
      {typeof metadata.hook === 'string' && row('Hook', metadata.hook)}
      {typeof metadata.script === 'string' && row('Script', metadata.script)}
      {typeof metadata.cta === 'string' && row('CTA', metadata.cta)}
      {typeof metadata.voice === 'string' && row('Voz', metadata.voice)}
      {typeof metadata.music_style === 'string' && row('Música', metadata.music_style)}
      {typeof metadata.series === 'string' && row('Serie', metadata.series)}
      {tags.length > 0 && row('Tags', tags.join(', '))}
      {sources.length > 0 &&
        row(
          'Fuentes',
          <ul className="list-disc list-inside space-y-0.5">
            {sources.map((s, i) => {
              if (typeof s === 'string') {
                return isHttpsUrl(s) ? (
                  <li key={i}>
                    <SafeExternalLink href={s}>{s}</SafeExternalLink>
                  </li>
                ) : (
                  <li key={i}>{s}</li>
                )
              }
              if (s && typeof s === 'object' && typeof (s as { url?: unknown }).url === 'string') {
                const url = (s as { url: string; title?: string }).url
                const title = (s as { title?: string }).title
                return isHttpsUrl(url) ? (
                  <li key={i}>
                    <SafeExternalLink href={url}>{title || url}</SafeExternalLink>
                  </li>
                ) : (
                  <li key={i}>{title || url}</li>
                )
              }
              return <li key={i}>{prettyMetaValue(s, 120)}</li>
            })}
          </ul>,
        )}
      {typeof metadata.notes === 'string' && row('Notas', metadata.notes)}
      {extras.map(([k, v]) => row(k, prettyMetaValue(v)))}
    </div>
  )
}

export function RendimientoDashboard({ data }: { data: RendimientoPayload }) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [accountFilter, setAccountFilter] = useState('')
  const [categoryFilter, setCategoryFilter] = useState('')
  const [producerFilter, setProducerFilter] = useState('')
  const [styleFilter, setStyleFilter] = useState('')
  const [seriesFilter, setSeriesFilter] = useState('')
  const [tagFilter, setTagFilter] = useState('')
  const [mediaTypeFilter, setMediaTypeFilter] = useState('')
  const [fromDate, setFromDate] = useState('')
  const [toDate, setToDate] = useState('')
  const [sortKey, setSortKey] = useState<SortKey>('views')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')
  const [workingBy, setWorkingBy] = useState<WorkingGroupBy>('style')
  const [storyWorkingBy, setStoryWorkingBy] = useState<WorkingGroupBy>('style')
  const [expanded, setExpanded] = useState<string | null>(null)
  const [historyByPost, setHistoryByPost] = useState<Record<string, InsightSnapshot[]>>({})
  const [fullMetaByPost, setFullMetaByPost] = useState<Record<string, Record<string, unknown> | null>>({})
  const [productionByPost, setProductionByPost] = useState<
    Record<
      string,
      {
        producer: string | null
        agent_key_name: string | null
        generation_context: Record<string, unknown> | null
      }
    >
  >({})
  const [historyLoading, setHistoryLoading] = useState<string | null>(null)
  const [historyError, setHistoryError] = useState<string | null>(null)
  /** Generation + AbortController so a fast A→B expand does not clear B's loading or set A's error. */
  const historyFetchGen = useRef(0)
  const historyAbortRef = useRef<AbortController | null>(null)

  async function toggleExpand(postId: string) {
    if (expanded === postId) {
      historyAbortRef.current?.abort()
      historyFetchGen.current += 1
      setExpanded(null)
      setHistoryError(null)
      setHistoryLoading(null)
      return
    }
    setExpanded(postId)
    setHistoryError(null)
    if (historyByPost[postId] && postId in fullMetaByPost && postId in productionByPost) return

    historyAbortRef.current?.abort()
    const ac = new AbortController()
    historyAbortRef.current = ac
    const gen = ++historyFetchGen.current
    setHistoryLoading(postId)
    try {
      const res = await fetch(
        `/api/admin/social/insights-history?post_id=${encodeURIComponent(postId)}`,
        { signal: ac.signal },
      )
      const body = (await res.json().catch(() => ({}))) as {
        history?: InsightSnapshot[]
        metadata?: Record<string, unknown> | null
        producer?: string | null
        agent_key_name?: string | null
        generation_context?: Record<string, unknown> | null
        error?: string
      }
      if (gen !== historyFetchGen.current) return
      if (!res.ok) throw new Error(body.error ?? 'Error al cargar historial')
      setHistoryByPost((prev) => ({ ...prev, [postId]: body.history ?? [] }))
      setFullMetaByPost((prev) => ({ ...prev, [postId]: body.metadata ?? null }))
      setProductionByPost((prev) => ({
        ...prev,
        [postId]: {
          producer: body.producer ?? null,
          agent_key_name: body.agent_key_name ?? null,
          generation_context: body.generation_context ?? null,
        },
      }))
    } catch (e) {
      if (gen !== historyFetchGen.current) return
      if (e instanceof DOMException && e.name === 'AbortError') return
      setHistoryError(e instanceof Error ? e.message : 'Error al cargar historial')
    } finally {
      if (gen === historyFetchGen.current) {
        setHistoryLoading(null)
      }
    }
  }

  async function syncNow() {
    setBusy(true)
    setMessage(null)
    try {
      const res = await fetch('/api/admin/social/insights-sync', { method: 'POST' })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error((body as { error?: string }).error ?? 'Error al sincronizar')
      const s = body as {
        inserted: number
        accounts: Array<{ username: string; ok: number; errors: number; skipped: number }>
        partial?: boolean
        stop_reason?: string
      }
      const parts = s.accounts.map((a) => `${a.username}: ${a.ok} ok / ${a.errors} err / ${a.skipped} skip`)
      const partialNote = s.partial
        ? ` (parcial${s.stop_reason === 'time_budget' ? ': límite de tiempo' : s.stop_reason === 'lease_lost' ? ': lease' : ''})`
        : ''
      setMessage(`Actualizado: ${s.inserted} capturas${partialNote}. ${parts.join(' · ')}`)
      startTransition(() => router.refresh())
    } catch (e) {
      setMessage(e instanceof Error ? e.message : 'Error al sincronizar')
    } finally {
      setBusy(false)
    }
  }

  function toggleSort(key: SortKey) {
    if (sortKey === key) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))
    else {
      setSortKey(key)
      setSortDir(key === 'published_at' || key === 'captured_at' ? 'desc' : 'desc')
    }
  }

  const filtered = useMemo(() => {
    let rows = data.posts
    if (accountFilter) rows = rows.filter((p) => p.account_id === accountFilter)
    if (categoryFilter) rows = rows.filter((p) => p.category === categoryFilter)
    if (producerFilter) rows = rows.filter((p) => p.producer === producerFilter)
    if (styleFilter) rows = rows.filter((p) => p.style === styleFilter)
    if (seriesFilter) rows = rows.filter((p) => p.series === seriesFilter)
    if (tagFilter) rows = rows.filter((p) => p.tags.includes(tagFilter))
    if (mediaTypeFilter) {
      rows = rows.filter((p) => displayMediaType(p.media_type, p.media_urls, p.platform) === mediaTypeFilter)
    }
    if (fromDate) {
      rows = rows.filter((p) => {
        const key = chicagoDateKey(p.published_at)
        return key != null && key >= fromDate
      })
    }
    if (toDate) {
      rows = rows.filter((p) => {
        const key = chicagoDateKey(p.published_at)
        return key != null && key <= toDate
      })
    }
    const dir: 1 | -1 = sortDir === 'asc' ? 1 : -1
    const sorted = [...rows].sort((a, b) => {
      const metric = (p: RendimientoPost): number | null => {
        switch (sortKey) {
          case 'published_at':
            return p.published_at ? new Date(p.published_at).getTime() : null
          case 'captured_at':
            return p.latest?.captured_at ? new Date(p.latest.captured_at).getTime() : null
          case 'avg_watch_time_ms':
            return p.latest?.avg_watch_time_ms ?? null
          default:
            return p.latest?.[sortKey] ?? null
        }
      }
      return compareNullableNumber(metric(a), metric(b), dir)
    })
    return sorted
  }, [
    data.posts,
    accountFilter,
    categoryFilter,
    producerFilter,
    styleFilter,
    seriesFilter,
    tagFilter,
    mediaTypeFilter,
    fromDate,
    toDate,
    sortKey,
    sortDir,
  ])

  const workingRows = useMemo(() => aggregateWorkingGroups(filtered, workingBy), [workingBy, filtered])
  const producerRows = useMemo(
    () => aggregateByProducer(filtered.filter(isFeedRendimientoPost)),
    [filtered],
  )
  const storyWorkingRows = useMemo(
    () => aggregateStoryWorkingGroups(filtered.filter(isStoryRendimientoPost), storyWorkingBy),
    [storyWorkingBy, filtered],
  )
  const stories = data.stories
  const hasStories = (stories?.totals.count ?? 0) > 0

  const sortLabel = (key: SortKey, label: string) => (
    <button type="button" className="hover:underline inline-flex items-center gap-0.5" onClick={() => toggleSort(key)}>
      {label}
      {sortKey === key ? (sortDir === 'asc' ? ' ↑' : ' ↓') : ''}
    </button>
  )

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-bold">Rendimiento</h1>
        <Button type="button" size="sm" onClick={syncNow} disabled={busy || pending}>
          {busy ? <Loader2 className="animate-spin" /> : <RefreshCw />}
          Actualizar ahora
        </Button>
        {message && <p className="text-sm text-muted-foreground flex-1 min-w-[12rem]">{message}</p>}
      </div>

      <RendimientoPlaybook accounts={data.accounts} accountFilter={accountFilter} />

      {data.banners.length > 0 && (
        <div className="space-y-2">
          {data.banners.map((b) => (
            <div
              key={b.accountId + b.errorCode}
              className="border border-yellow-700/50 bg-yellow-950/30 text-yellow-200 text-sm px-3 py-2 rounded-lg"
              role="status"
            >
              {b.message}{' '}
              <a href="/admin/social/settings" className="underline hover:no-underline">
                Ir a Configuración
              </a>
            </div>
          ))}
        </div>
      )}

      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium">Promedios por categoría · Reels y posts</CardTitle>
          </CardHeader>
          <CardContent className="text-xs space-y-1">
            {data.byCategory.length === 0 && <p className="text-muted-foreground">Sin datos aún.</p>}
            {data.byCategory.map((r) => (
              <div key={r.key} className="flex justify-between gap-2 border-b border-border/40 py-1">
                <span>{r.key} <span className="text-muted-foreground">({r.count})</span></span>
                <span>
                  {r.views?.toLocaleString('es-MX') ?? '—'} vistas · {r.reach?.toLocaleString('es-MX') ?? '—'} alcance ·{' '}
                  {r.likes?.toLocaleString('es-MX') ?? '—'} likes
                </span>
              </div>
            ))}
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium">Promedios por cuenta · Reels y posts</CardTitle>
          </CardHeader>
          <CardContent className="text-xs space-y-1">
            {data.byAccount.length === 0 && <p className="text-muted-foreground">Sin datos aún.</p>}
            {data.byAccount.map((r) => (
              <div key={r.key} className="flex justify-between gap-2 border-b border-border/40 py-1">
                <span>{r.key} <span className="text-muted-foreground">({r.count})</span></span>
                <span>
                  {r.views?.toLocaleString('es-MX') ?? '—'} vistas · {r.reach?.toLocaleString('es-MX') ?? '—'} alcance ·{' '}
                  {r.likes?.toLocaleString('es-MX') ?? '—'} likes
                </span>
              </div>
            ))}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-medium">Top 5 por vistas · Reels y posts</CardTitle>
        </CardHeader>
        <CardContent className="text-sm space-y-1">
          {data.top5.length === 0 && <p className="text-muted-foreground text-xs">Sin datos aún.</p>}
          <ol className="list-decimal list-inside space-y-1">
            {data.top5.map((t) => (
              <li key={t.id} className="flex flex-wrap gap-2 items-baseline">
                <span className="font-medium">{t.views?.toLocaleString('es-MX')} vistas</span>
                <span className="text-muted-foreground">{t.account}</span>
                {t.topic && <span>— {t.topic}</span>}
                {t.permalink && (
                  <SafeExternalLink href={t.permalink}>
                    ver <ExternalLink className="size-3" />
                  </SafeExternalLink>
                )}
              </li>
            ))}
          </ol>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-medium">Por productor · Reels y posts</CardTitle>
          <p className="text-xs text-muted-foreground mt-0.5">
            Comparación por productor (Stories no entran). Respeta los filtros de cuenta y fecha.
            Retención = tiempo medio de visualización.
          </p>
        </CardHeader>
        <CardContent className="text-xs">
          {producerRows.length === 0 && <p className="text-muted-foreground">Sin datos aún.</p>}
          {producerRows.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="text-left text-muted-foreground">
                  <tr>
                    <th className="pr-3 py-1">Productor</th>
                    <th className="pr-3 py-1">Posts</th>
                    <th className="pr-3 py-1">Mediana de vistas</th>
                    <th className="pr-3 py-1">Promedio de vistas</th>
                    <th className="pr-3 py-1">Retención promedio</th>
                    <th className="pr-3 py-1">Likes</th>
                    <th className="pr-3 py-1">Guardados</th>
                    <th className="pr-3 py-1">Compartidos</th>
                  </tr>
                </thead>
                <tbody>
                  {producerRows.map((r) => (
                    <tr key={r.producer} className="border-t border-border/40">
                      <td className="pr-3 py-1 font-medium">{r.producer}</td>
                      <td className="pr-3 py-1">{r.count}</td>
                      <td className="pr-3 py-1">
                        <MetricCell value={r.median_views != null ? Math.round(r.median_views) : null} />
                      </td>
                      <td className="pr-3 py-1">
                        <MetricCell value={r.avg_views != null ? Math.round(r.avg_views) : null} />
                      </td>
                      <td className="pr-3 py-1 whitespace-nowrap">{formatWatchSeconds(r.avg_watch_time_ms)}</td>
                      <td className="pr-3 py-1"><MetricCell value={r.total_likes} /></td>
                      <td className="pr-3 py-1"><MetricCell value={r.total_saved} /></td>
                      <td className="pr-3 py-1"><MetricCell value={r.total_shares} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2 flex flex-row flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="text-sm font-medium">Qué está funcionando · Reels y posts</CardTitle>
            <p className="text-xs text-muted-foreground mt-0.5">
              Engagement = (likes + comentarios + guardados + shares) / vistas · solo si las cuatro métricas están presentes · promedios ignoran nulos
            </p>
          </div>
          <label className="flex items-center gap-2 text-xs">
            <span className="text-muted-foreground">Agrupar por</span>
            <select
              className="h-8 rounded-lg border border-border bg-background px-2"
              value={workingBy}
              onChange={(e) => setWorkingBy(e.target.value as WorkingGroupBy)}
            >
              <option value="style">Estilo</option>
              <option value="producer">Productor</option>
              <option value="category">Categoría</option>
              <option value="series">Serie</option>
              <option value="tag">Tag</option>
            </select>
          </label>
        </CardHeader>
        <CardContent className="text-xs">
          {data.metadataSparse && (
            <p className="text-muted-foreground mb-2">
              Pocos posts tienen metadata de agente. Los agentes pueden enviar un objeto{' '}
              <code className="text-[0.7rem]">metadata</code> al crear o con PATCH (ver guía del agente).
            </p>
          )}
          {workingRows.length === 0 && <p className="text-muted-foreground">Sin datos aún.</p>}
          {workingRows.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="text-left text-muted-foreground">
                  <tr>
                    <th className="pr-3 py-1">Grupo</th>
                    <th className="pr-3 py-1">Posts</th>
                    <th className="pr-3 py-1">Avg vistas</th>
                    <th className="pr-3 py-1">Avg likes</th>
                    <th className="pr-3 py-1">Avg shares</th>
                    <th className="pr-3 py-1">Avg saves</th>
                    <th className="pr-3 py-1" title="(likes+comentarios+guardados+shares)/vistas">
                      Engagement
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {workingRows.map((r) => (
                    <tr key={r.key} className="border-t border-border/40">
                      <td className="pr-3 py-1 font-medium">{r.key}</td>
                      <td className="pr-3 py-1">{r.count}</td>
                      <td className="pr-3 py-1"><MetricCell value={r.avg_views != null ? Math.round(r.avg_views) : null} /></td>
                      <td className="pr-3 py-1"><MetricCell value={r.avg_likes != null ? Math.round(r.avg_likes) : null} /></td>
                      <td className="pr-3 py-1"><MetricCell value={r.avg_shares != null ? Math.round(r.avg_shares) : null} /></td>
                      <td className="pr-3 py-1"><MetricCell value={r.avg_saves != null ? Math.round(r.avg_saves) : null} /></td>
                      <td className="pr-3 py-1">{formatEngagement(r.engagement_rate)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      <section className="space-y-4 border-t border-border pt-6" aria-labelledby="rendimiento-stories-heading">
        <div>
          <h2 id="rendimiento-stories-heading" className="text-lg font-semibold">
            Stories
          </h2>
          <p className="text-xs text-muted-foreground mt-0.5">
            Estadísticas solo de historias de Instagram. No se mezclan con Reels, posts, TikTok ni YouTube.
          </p>
        </div>

        {!hasStories && <p className="text-sm text-muted-foreground">Sin Stories aún.</p>}

        {hasStories && stories && (
          <>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
              <StoryKpi label="Stories publicadas" value={stories.totals.count.toLocaleString('es-MX')} />
              <StoryKpi label="Promedio de vistas" value={formatAvg(stories.totals.avg_views)} />
              <StoryKpi label="Promedio de alcance" value={formatAvg(stories.totals.avg_reach)} />
              <StoryKpi label="Promedio de respuestas" value={formatAvg(stories.totals.avg_replies)} />
              <StoryKpi
                label="Promedio de salidas"
                value={formatAvg(stories.totals.avg_exits)}
                hint={
                  stories.totals.exit_rate == null
                    ? 'Tasa de salida: —'
                    : `Tasa de salida: ${formatEngagement(stories.totals.exit_rate)}`
                }
              />
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <Card>
                <CardHeader className="pb-2">
                  <CardTitle className="text-sm font-medium">Promedios por cuenta · Stories</CardTitle>
                </CardHeader>
                <CardContent className="text-xs space-y-1">
                  {stories.byAccount.length === 0 && (
                    <p className="text-muted-foreground">Sin datos aún.</p>
                  )}
                  {stories.byAccount.map((r) => (
                    <div key={r.key} className="flex justify-between gap-2 border-b border-border/40 py-1">
                      <span>
                        {r.key} <span className="text-muted-foreground">({r.count})</span>
                      </span>
                      <span>
                        {formatAvg(r.avg_views)} vistas · {formatAvg(r.avg_reach)} alcance ·{' '}
                        {formatAvg(r.avg_replies)} resp. · {formatAvg(r.avg_exits)} salidas
                      </span>
                    </div>
                  ))}
                </CardContent>
              </Card>
              <Card>
                <CardHeader className="pb-2">
                  <CardTitle className="text-sm font-medium">Promedios por categoría · Stories</CardTitle>
                </CardHeader>
                <CardContent className="text-xs space-y-1">
                  {stories.byCategory.length === 0 && (
                    <p className="text-muted-foreground">Sin datos aún.</p>
                  )}
                  {stories.byCategory.map((r) => (
                    <div key={r.key} className="flex justify-between gap-2 border-b border-border/40 py-1">
                      <span>
                        {r.key} <span className="text-muted-foreground">({r.count})</span>
                      </span>
                      <span>
                        {formatAvg(r.avg_views)} vistas · {formatAvg(r.avg_reach)} alcance ·{' '}
                        {formatAvg(r.avg_replies)} resp. · {formatAvg(r.avg_navigation)} nav.
                      </span>
                    </div>
                  ))}
                </CardContent>
              </Card>
            </div>

            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-medium">Top 5 Stories</CardTitle>
              </CardHeader>
              <CardContent className="text-sm space-y-1">
                {stories.top5.length === 0 && (
                  <p className="text-muted-foreground text-xs">Sin datos aún.</p>
                )}
                <ol className="list-decimal list-inside space-y-1">
                  {stories.top5.map((t) => (
                    <li key={t.id} className="flex flex-wrap gap-2 items-baseline">
                      <span className="font-medium">{formatAvg(t.views)} vistas</span>
                      <span className="text-muted-foreground">
                        {formatAvg(t.reach)} alcance · {formatAvg(t.replies)} resp.
                      </span>
                      <span className="text-muted-foreground">{t.account}</span>
                      {t.topic && <span>— {t.topic}</span>}
                      {t.permalink && (
                        <SafeExternalLink href={t.permalink}>
                          ver <ExternalLink className="size-3" />
                        </SafeExternalLink>
                      )}
                    </li>
                  ))}
                </ol>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2 flex flex-row flex-wrap items-center justify-between gap-2">
                <div>
                  <CardTitle className="text-sm font-medium">Qué está funcionando · Stories</CardTitle>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Promedios de vistas, alcance, respuestas y salidas · ignoran nulos · solo Stories con captura ok
                  </p>
                </div>
                <label className="flex items-center gap-2 text-xs">
                  <span className="text-muted-foreground">Agrupar por</span>
                  <select
                    className="h-8 rounded-lg border border-border bg-background px-2"
                    value={storyWorkingBy}
                    onChange={(e) => setStoryWorkingBy(e.target.value as WorkingGroupBy)}
                  >
                    <option value="style">Estilo</option>
                    <option value="producer">Productor</option>
                    <option value="category">Categoría</option>
                    <option value="series">Serie</option>
                    <option value="tag">Tag</option>
                  </select>
                </label>
              </CardHeader>
              <CardContent className="text-xs">
                {storyWorkingRows.length === 0 && <p className="text-muted-foreground">Sin datos aún.</p>}
                {storyWorkingRows.length > 0 && (
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead className="text-left text-muted-foreground">
                        <tr>
                          <th className="pr-3 py-1">Grupo</th>
                          <th className="pr-3 py-1">Stories</th>
                          <th className="pr-3 py-1">Avg vistas</th>
                          <th className="pr-3 py-1">Avg alcance</th>
                          <th className="pr-3 py-1">Avg respuestas</th>
                          <th className="pr-3 py-1">Avg salidas</th>
                        </tr>
                      </thead>
                      <tbody>
                        {storyWorkingRows.map((r) => (
                          <tr key={r.key} className="border-t border-border/40">
                            <td className="pr-3 py-1 font-medium">{r.key}</td>
                            <td className="pr-3 py-1">{r.count}</td>
                            <td className="pr-3 py-1">
                              <MetricCell value={r.avg_views != null ? Math.round(r.avg_views) : null} />
                            </td>
                            <td className="pr-3 py-1">
                              <MetricCell value={r.avg_reach != null ? Math.round(r.avg_reach) : null} />
                            </td>
                            <td className="pr-3 py-1">
                              <MetricCell value={r.avg_replies != null ? Math.round(r.avg_replies) : null} />
                            </td>
                            <td className="pr-3 py-1">
                              <MetricCell value={r.avg_exits != null ? Math.round(r.avg_exits) : null} />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </CardContent>
            </Card>
          </>
        )}
      </section>

      <div className="flex flex-wrap gap-3 items-end text-sm">
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">Cuenta</span>
          <select
            className="h-8 rounded-lg border border-border bg-background px-2"
            value={accountFilter}
            onChange={(e) => setAccountFilter(e.target.value)}
          >
            <option value="">Todas</option>
            {data.accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.username ? `@${a.username}` : a.label} ({a.platform})
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">Tipo</span>
          <select
            className="h-8 rounded-lg border border-border bg-background px-2"
            value={mediaTypeFilter}
            onChange={(e) => setMediaTypeFilter(e.target.value)}
          >
            <option value="">Todos</option>
            <option value="reel">Reel</option>
            <option value="imagen">Imagen</option>
            <option value="carrusel">Carrusel</option>
            <option value="story">Story</option>
            <option value="video">Video</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">Categoría</span>
          <select
            className="h-8 rounded-lg border border-border bg-background px-2"
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
          >
            <option value="">Todas</option>
            {data.categories.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">Productor</span>
          <select
            className="h-8 rounded-lg border border-border bg-background px-2"
            value={producerFilter}
            onChange={(e) => setProducerFilter(e.target.value)}
          >
            <option value="">Todos</option>
            {data.producers.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">Estilo</span>
          <select
            className="h-8 rounded-lg border border-border bg-background px-2"
            value={styleFilter}
            onChange={(e) => setStyleFilter(e.target.value)}
          >
            <option value="">Todos</option>
            {data.styles.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">Serie</span>
          <select
            className="h-8 rounded-lg border border-border bg-background px-2"
            value={seriesFilter}
            onChange={(e) => setSeriesFilter(e.target.value)}
          >
            <option value="">Todas</option>
            {data.seriesList.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">Tag</span>
          <select
            className="h-8 rounded-lg border border-border bg-background px-2"
            value={tagFilter}
            onChange={(e) => setTagFilter(e.target.value)}
          >
            <option value="">Todos</option>
            {data.allTags.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">Desde</span>
          <input
            type="date"
            className="h-8 rounded-lg border border-border bg-background px-2"
            value={fromDate}
            onChange={(e) => setFromDate(e.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">Hasta</span>
          <input
            type="date"
            className="h-8 rounded-lg border border-border bg-background px-2"
            value={toDate}
            onChange={(e) => setToDate(e.target.value)}
          />
        </label>
        <span className="text-xs text-muted-foreground pb-2">{filtered.length} posts</span>
      </div>

      <div className="overflow-x-auto border border-border rounded-lg">
        <table className="w-full text-xs">
          <thead className="bg-muted/40 text-left">
            <tr>
              <th className="p-2 w-8" />
              <th className="p-2">Cuenta</th>
              <th className="p-2">{sortLabel('published_at', 'Fecha')}</th>
              <th className="p-2">Tipo</th>
              <th className="p-2">Miniatura</th>
              <th className="p-2">Meta</th>
              <th className="p-2">Categoría</th>
              <th className="p-2">Tema / idea</th>
              <th className="p-2">Enlaces</th>
              <th className="p-2">{sortLabel('views', 'Vistas')}</th>
              <th className="p-2">{sortLabel('reach', 'Alcance')}</th>
              <th className="p-2">{sortLabel('likes', 'Likes')}</th>
              <th className="p-2">{sortLabel('comments', 'Coment.')}</th>
              <th className="p-2">Respuestas</th>
              <th className="p-2">{sortLabel('saved', 'Guardados')}</th>
              <th className="p-2">{sortLabel('shares', 'Shares')}</th>
              <th className="p-2">Navegación</th>
              <th className="p-2">{sortLabel('avg_watch_time_ms', 'Watch')}</th>
              <th className="p-2">{sortLabel('captured_at', 'Capturado')}</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((p) => {
              const open = expanded === p.id
              const type = displayMediaType(p.media_type, p.media_urls, p.platform)
              const isStory = p.media_type === 'story'
              const storyLabel = storyStatusLabel(p)
              const storyState = storyCaptureState(p)
              const history = historyByPost[p.id] ?? p.history
              const loadingHistory = historyLoading === p.id
              return (
                <Fragment key={p.id}>
                  <tr
                    className="border-t border-border/60 hover:bg-muted/20 cursor-pointer"
                    onClick={() => void toggleExpand(p.id)}
                  >
                    <td className="p-2">
                      {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                    </td>
                    <td className="p-2 whitespace-nowrap">
                      {p.account_username ? `@${p.account_username}` : p.account_label}
                    </td>
                    <td className="p-2 whitespace-nowrap">{formatChicago(p.published_at)}</td>
                    <td className="p-2">
                      <div className="flex flex-col gap-1 items-start">
                        <Badge variant="secondary" className="text-[0.65rem]">
                          {type}
                        </Badge>
                        {storyLabel && (
                          <Badge
                            variant={storyState === 'expired_no_data' || storyState === 'no_media_id' ? 'destructive' : 'secondary'}
                            className="text-[0.65rem] font-normal"
                          >
                            {storyLabel}
                          </Badge>
                        )}
                      </div>
                    </td>
                    <td className="p-2" onClick={(e) => e.stopPropagation()}>
                      <RendimientoThumb post={p} />
                    </td>
                    <td className="p-2">
                      <div className="flex flex-wrap gap-1 max-w-[10rem]">
                        {p.producer && <MetaBadge>{p.producer}</MetaBadge>}
                        {p.style && <MetaBadge>{p.style}</MetaBadge>}
                        {p.duration_sec != null && <MetaBadge>{Math.round(p.duration_sec)}s</MetaBadge>}
                        {!p.producer && !p.style && p.duration_sec == null && (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </div>
                    </td>
                    <td className="p-2">{p.category ?? '—'}</td>
                    <td className="p-2" onClick={(e) => e.stopPropagation()}>
                      <div className="font-medium">{p.topic ?? '—'}</div>
                      <ExpandableText text={p.summary ?? ''} label="idea" />
                      {p.notes && <ExpandableText text={p.notes} label="notas" />}
                      <ExpandableText text={p.caption} label="caption" />
                    </td>
                    <td className="p-2" onClick={(e) => e.stopPropagation()}>
                      <div className="flex flex-col gap-0.5">
                        {p.published_permalink && (
                          <SafeExternalLink href={p.published_permalink}>IG</SafeExternalLink>
                        )}
                        {p.blog_url && (
                          <SafeExternalLink href={p.blog_url}>Blog</SafeExternalLink>
                        )}
                      </div>
                    </td>
                    <td className="p-2"><MetricCell value={p.latest?.views} /></td>
                    <td className="p-2"><MetricCell value={p.latest?.reach} /></td>
                    <td className="p-2">{isStory ? <span className="text-muted-foreground">—</span> : <MetricCell value={p.latest?.likes} />}</td>
                    <td className="p-2">{isStory ? <span className="text-muted-foreground">—</span> : <MetricCell value={p.latest?.comments} />}</td>
                    <td className="p-2">{isStory ? <MetricCell value={p.latest?.replies} /> : <span className="text-muted-foreground">—</span>}</td>
                    <td className="p-2">{isStory ? <span className="text-muted-foreground">—</span> : <MetricCell value={p.latest?.saved} />}</td>
                    <td className="p-2"><MetricCell value={p.latest?.shares} /></td>
                    <td className="p-2">
                      {isStory ? (
                        <MetricCell value={p.latest?.navigation} />
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </td>
                    <td className="p-2 whitespace-nowrap">
                      {isStory ? <span className="text-muted-foreground">—</span> : formatWatchSeconds(p.latest?.avg_watch_time_ms)}
                    </td>
                    <td className="p-2 whitespace-nowrap">
                      <div className="flex flex-col gap-0.5 items-start">
                        <span>{formatChicago(p.latest?.captured_at)}</span>
                        {p.latest && p.latest.status !== 'ok' && p.latest.error_code !== 'story_insufficient_viewers' && (
                          <Badge
                            variant="destructive"
                            className="text-[0.65rem]"
                            title={p.latest.error_message ?? undefined}
                          >
                            {p.latest.status}
                            {p.latest.error_code ? ` · ${p.latest.error_code}` : ''}
                          </Badge>
                        )}
                      </div>
                    </td>
                  </tr>
                  {open && (
                    <tr className="bg-muted/10">
                      <td colSpan={19} className="p-3">
                        {loadingHistory && (
                          <p className="text-xs text-muted-foreground flex items-center gap-1.5 mb-2">
                            <Loader2 className="size-3 animate-spin" /> Cargando historial…
                          </p>
                        )}
                        {historyError && expanded === p.id && (
                          <p className="text-xs text-red-400 mb-2">{historyError}</p>
                        )}
                        <div className="flex flex-wrap gap-6 items-start">
                          {isStory && (
                            <div className="min-w-[14rem]">
                              <p className="text-xs text-muted-foreground mb-1">Métricas de la historia</p>
                              <dl className="grid grid-cols-[9rem_1fr] gap-x-2 gap-y-0.5 text-xs">
                                <dt className="text-muted-foreground">Vistas</dt>
                                <dd><MetricCell value={p.latest?.views} /></dd>
                                <dt className="text-muted-foreground">Alcance</dt>
                                <dd><MetricCell value={p.latest?.reach} /></dd>
                                <dt className="text-muted-foreground">Respuestas</dt>
                                <dd><MetricCell value={p.latest?.replies} /></dd>
                                <dt className="text-muted-foreground">Compartidos</dt>
                                <dd><MetricCell value={p.latest?.shares} /></dd>
                                <dt className="text-muted-foreground">Navegación</dt>
                                <dd><MetricCell value={p.latest?.navigation} /></dd>
                                <dt className="text-muted-foreground">Avanzar</dt>
                                <dd><MetricCell value={p.latest?.taps_forward} /></dd>
                                <dt className="text-muted-foreground">Retroceder</dt>
                                <dd><MetricCell value={p.latest?.taps_back} /></dd>
                                <dt className="text-muted-foreground">Siguiente historia</dt>
                                <dd><MetricCell value={p.latest?.swipe_forward} /></dd>
                                <dt className="text-muted-foreground">Salidas</dt>
                                <dd><MetricCell value={p.latest?.exits} /></dd>
                                <dt className="text-muted-foreground">Visitas al perfil</dt>
                                <dd><MetricCell value={p.latest?.profile_visits} /></dd>
                                <dt className="text-muted-foreground">Seguidores</dt>
                                <dd><MetricCell value={p.latest?.follows} /></dd>
                              </dl>
                            </div>
                          )}
                          <div>
                            <p className="text-xs text-muted-foreground mb-1">Historial de vistas</p>
                            <Sparkline
                              values={[...history]
                                .filter((h) => h.status === 'ok' && h.views != null)
                                .reverse()
                                .map((h) => h.views as number)}
                            />
                          </div>
                          <div className="overflow-x-auto flex-1 min-w-[16rem]">
                            <table className="text-xs w-full max-w-xl">
                              <thead>
                                <tr className="text-muted-foreground text-left">
                                  <th className="pr-3 py-1">Capturado</th>
                                  <th className="pr-3 py-1">Estado</th>
                                  <th className="pr-3 py-1">Vistas</th>
                                  <th className="pr-3 py-1">Alcance</th>
                                  <th className="pr-3 py-1">{isStory ? 'Respuestas' : 'Likes'}</th>
                                  <th className="pr-3 py-1">{isStory ? 'Salidas' : 'Watch'}</th>
                                </tr>
                              </thead>
                              <tbody>
                                {!loadingHistory && history.length === 0 && (
                                  <tr>
                                    <td colSpan={6} className="py-1 text-muted-foreground">
                                      Sin capturas todavía.
                                    </td>
                                  </tr>
                                )}
                                {history.map((h) => (
                                  <tr key={h.id} className="border-t border-border/40">
                                    <td className="pr-3 py-1 whitespace-nowrap">{formatChicago(h.captured_at)}</td>
                                    <td className="pr-3 py-1">{h.status}{h.error_code ? ` (${h.error_code})` : ''}</td>
                                    <td className="pr-3 py-1"><MetricCell value={h.views} /></td>
                                    <td className="pr-3 py-1"><MetricCell value={h.reach} /></td>
                                    <td className="pr-3 py-1">
                                      {isStory ? <MetricCell value={h.replies} /> : <MetricCell value={h.likes} />}
                                    </td>
                                    <td className="pr-3 py-1">
                                      {isStory ? <MetricCell value={h.exits} /> : formatWatchSeconds(h.avg_watch_time_ms)}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                          <ProductionDetailPanel
                            producer={productionByPost[p.id]?.producer ?? p.producer}
                            agentKeyName={productionByPost[p.id]?.agent_key_name ?? p.agent_key_name}
                            generationContext={
                              productionByPost[p.id]?.generation_context ?? p.generation_context
                            }
                            metadata={
                              fullMetaByPost[p.id] !== undefined
                                ? fullMetaByPost[p.id]
                                : p.metadata
                            }
                          />
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              )
            })}
            {filtered.length === 0 && (
              <tr>
                <td colSpan={19} className="p-6 text-center text-muted-foreground">
                  No hay posts publicados con estos filtros.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}
