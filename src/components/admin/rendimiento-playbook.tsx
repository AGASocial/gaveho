'use client'

import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { ChevronDown, ChevronRight, Loader2 } from 'lucide-react'
import { formatChicago, type RendimientoPayload } from '@/lib/social/rendimiento-shared'

type PlaybookAccount = RendimientoPayload['accounts'][number]

type PlaybookView = {
  account_id: string
  username: string | null
  platform: string
  version: number
  updated_at: string
  updated_by: string | null
  change_summary: string | null
  prompt_markdown: string
  source_stats: Record<string, unknown> | null
}

type HistoryItem = {
  version: number
  created_at: string
  updated_by: string | null
  change_summary: string | null
  prompt_markdown: string
}

export function RendimientoPlaybook({
  accounts,
  accountFilter,
}: {
  accounts: PlaybookAccount[]
  accountFilter: string
}) {
  const [open, setOpen] = useState(true)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [pickedAccount, setPickedAccount] = useState('')
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [playbook, setPlaybook] = useState<PlaybookView | null>(null)
  const [history, setHistory] = useState<HistoryItem[]>([])
  const [draft, setDraft] = useState('')
  const [changeSummary, setChangeSummary] = useState('')
  const [viewing, setViewing] = useState<HistoryItem | null>(null)

  const selectedId = accountFilter || pickedAccount

  useEffect(() => {
    if (!selectedId) return
    let cancelled = false
    const ac = new AbortController()
    void Promise.resolve().then(() => {
      if (cancelled) return
      setLoading(true)
      setError(null)
      setViewing(null)
    })
    fetch(`/api/admin/social/playbook?account=${encodeURIComponent(selectedId)}`, { signal: ac.signal })
      .then(async (res) => {
        const json = (await res.json().catch(() => null)) as
          | { playbook?: PlaybookView | null; history?: HistoryItem[]; error?: string }
          | null
        if (!res.ok) throw new Error(json?.error || 'No se pudo cargar el playbook.')
        if (cancelled) return
        const next = json?.playbook ?? null
        setPlaybook(next)
        setHistory(Array.isArray(json?.history) ? json.history : [])
        setDraft(next?.prompt_markdown ?? '')
        setChangeSummary('')
      })
      .catch((err: unknown) => {
        if (cancelled || (err instanceof DOMException && err.name === 'AbortError')) return
        setError(err instanceof Error ? err.message : 'No se pudo cargar el playbook.')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
      ac.abort()
    }
  }, [selectedId])

  async function save() {
    if (!selectedId) return
    setSaving(true)
    setError(null)
    try {
      const res = await fetch(`/api/admin/social/playbook?account=${encodeURIComponent(selectedId)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          prompt_markdown: draft,
          change_summary: changeSummary.trim() || undefined,
        }),
      })
      const json = (await res.json().catch(() => null)) as { playbook?: PlaybookView; error?: string } | null
      if (!res.ok) throw new Error(json?.error || 'No se pudo guardar el playbook.')
      const reload = await fetch(`/api/admin/social/playbook?account=${encodeURIComponent(selectedId)}`)
      const data = (await reload.json().catch(() => null)) as
        | { playbook?: PlaybookView | null; history?: HistoryItem[]; error?: string }
        | null
      if (!reload.ok) throw new Error(data?.error || 'Guardado, pero no se pudo recargar el historial.')
      const next = data?.playbook ?? json?.playbook ?? null
      setPlaybook(next)
      setHistory(Array.isArray(data?.history) ? data.history : [])
      setDraft(next?.prompt_markdown ?? draft)
      setChangeSummary('')
      setViewing(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo guardar el playbook.')
    } finally {
      setSaving(false)
    }
  }

  const selectedAccount = accounts.find((a) => a.id === selectedId)

  return (
    <Card>
      <CardHeader className="pb-2">
        <button
          type="button"
          className="flex w-full items-center gap-2 text-left"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
        >
          {open ? <ChevronDown className="size-4 shrink-0" /> : <ChevronRight className="size-4 shrink-0" />}
          <CardTitle className="text-sm font-medium">Playbook vivo (Prompt dinámico)</CardTitle>
          {playbook && <Badge variant="secondary">v{playbook.version}</Badge>}
        </button>
        <p className="text-xs text-muted-foreground mt-0.5 pl-6">
          Fuente única para GAVEHO, Claude Reels, Cadenza Videos y Karidecor. Se inyecta antes de cada video.
        </p>
      </CardHeader>
      {open && (
        <CardContent className="space-y-3 text-sm">
          {!accountFilter && (
            <label className="flex flex-col gap-1 max-w-sm">
              <span className="text-xs text-muted-foreground">Cuenta del playbook</span>
              <select
                className="h-8 rounded-lg border border-border bg-background px-2"
                value={pickedAccount}
                onChange={(e) => setPickedAccount(e.target.value)}
              >
                <option value="">Elige una cuenta</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.username ? `@${a.username}` : a.label} ({a.platform})
                  </option>
                ))}
              </select>
            </label>
          )}

          {!selectedId && (
            <p className="text-xs text-muted-foreground">Elige una cuenta para ver o editar su playbook.</p>
          )}

          {selectedId && loading && (
            <p className="text-xs text-muted-foreground inline-flex items-center gap-1">
              <Loader2 className="size-3 animate-spin" /> Cargando playbook…
            </p>
          )}

          {error && <p className="text-xs text-destructive">{error}</p>}

          {selectedId && !loading && (
            <>
              {playbook ? (
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                  <span>
                    Versión <span className="text-foreground font-medium">v{playbook.version}</span>
                  </span>
                  <span>Actualizado {formatChicago(playbook.updated_at)}</span>
                  <span>Por {playbook.updated_by || '—'}</span>
                  {playbook.change_summary && <span>Cambio: {playbook.change_summary}</span>}
                  {selectedAccount && (
                    <span>
                      {selectedAccount.username ? `@${selectedAccount.username}` : selectedAccount.label}
                    </span>
                  )}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  Esta cuenta aún no tiene playbook. Escribe el prompt y guarda para crear la v1.
                </p>
              )}

              <label className="flex flex-col gap-1">
                <span className="text-xs text-muted-foreground">Prompt (markdown, texto plano)</span>
                <Textarea
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  className="min-h-64 font-mono text-xs"
                  spellCheck={false}
                />
              </label>
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-muted/30 p-2 text-xs">
                {draft || 'Vista previa vacía.'}
              </pre>

              <label className="flex flex-col gap-1 max-w-xl">
                <span className="text-xs text-muted-foreground">Resumen del cambio (opcional)</span>
                <Input
                  value={changeSummary}
                  maxLength={500}
                  onChange={(e) => setChangeSummary(e.target.value)}
                  placeholder="Qué cambió y por qué"
                />
              </label>

              <Button type="button" size="sm" onClick={save} disabled={saving || !draft.trim()}>
                {saving ? <Loader2 className="animate-spin" /> : null}
                Guardar nueva versión
              </Button>

              <div className="border-t border-border pt-3">
                <button
                  type="button"
                  className="flex items-center gap-1 text-xs font-medium"
                  onClick={() => setHistoryOpen((v) => !v)}
                  aria-expanded={historyOpen}
                >
                  {historyOpen ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
                  Historial de versiones
                </button>
                {historyOpen && (
                  <div className="mt-2 space-y-2">
                    {history.length === 0 && (
                      <p className="text-xs text-muted-foreground">Sin versiones anteriores.</p>
                    )}
                    {history.map((item) => (
                      <div key={item.version} className="rounded-lg border border-border/60 p-2 text-xs space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge variant="outline">v{item.version}</Badge>
                          <span className="text-muted-foreground">{formatChicago(item.created_at)}</span>
                          <span>{item.updated_by || '—'}</span>
                          {item.change_summary && (
                            <span className="text-muted-foreground">{item.change_summary}</span>
                          )}
                          <Button type="button" size="xs" variant="ghost" onClick={() => setViewing(item)}>
                            Ver
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={() => {
                              setDraft(item.prompt_markdown)
                              setViewing(item)
                            }}
                          >
                            Restaurar en el editor
                          </Button>
                        </div>
                      </div>
                    ))}
                    {viewing && (
                      <div className="space-y-1">
                        <p className="text-xs text-muted-foreground">Versión v{viewing.version}</p>
                        <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-muted/30 p-2 text-xs">
                          {viewing.prompt_markdown}
                        </pre>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </CardContent>
      )}
    </Card>
  )
}
