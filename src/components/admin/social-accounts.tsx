'use client'

import { type FormEvent, useCallback, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Loader2 } from 'lucide-react'

type Account = {
  id: string
  platform: string
  api_host: 'instagram' | 'facebook' | 'tiktok' | 'youtube'
  label: string
  username: string | null
  caption_voice: string | null
  token_expires_at: string | null
  is_active: boolean
  needs_reconnect?: boolean | null
}

async function json<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `Request failed (${res.status})`)
  return data as T
}

export function SocialAccounts({
  encryptionConfigured,
  tiktokConfigured = false,
  youtubeConfigured = false,
}: {
  encryptionConfigured: boolean
  tiktokConfigured?: boolean
  youtubeConfigured?: boolean
}) {
  const [accounts, setAccounts] = useState<Account[]>([])
  const [newLabel, setNewLabel] = useState('')
  const [newToken, setNewToken] = useState('')
  const [newIgId, setNewIgId] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const a = await json<{ accounts: Account[] }>(await fetch('/api/admin/social/accounts'))
      setAccounts(a.accounts)
    } catch (e) {
      setMessage(e instanceof Error ? e.message : 'Load failed')
    }
  }, [])

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const connected = params.get('tiktok') === 'connected'
    const ttError = params.get('tiktok_error')
    const ytConnected = params.get('youtube') === 'connected'
    const ytError = params.get('youtube_error')
    if (connected || ttError || ytConnected || ytError) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setMessage(
        connected
          ? 'Cuenta de TikTok conectada.'
          : ytConnected
            ? 'Cuenta de YouTube conectada.'
            : ttError
              ? `Falló la conexión de TikTok: ${ttError}`
              : ytError === 'not_configured'
                ? 'Falta configurar GOOGLE_YOUTUBE_CLIENT_ID / GOOGLE_YOUTUBE_CLIENT_SECRET en Vercel'
                : `Falló la conexión de YouTube: ${ytError}`,
      )
      window.history.replaceState(null, '', window.location.pathname)
    }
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

  const refreshToken = (id: string) =>
    run(`ref-${id}`, async () => {
      await json(await fetch(`/api/admin/social/accounts/${id}/refresh`, { method: 'POST' }))
      await load()
    })

  const toggleAccount = (a: Account) =>
    run(`tog-${a.id}`, async () => {
      await json(
        await fetch('/api/admin/social/accounts', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: a.id, isActive: !a.is_active }),
        })
      )
      await load()
    })

  const addAccount = (e: FormEvent) => {
    e.preventDefault()
    return run('add', async () => {
      const r = await json<{ accounts: Account[]; replaced: number }>(
        await fetch('/api/admin/social/accounts/token', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ label: newLabel, token: newToken, igUserId: newIgId }),
        })
      )
      setNewToken('')
      setNewIgId('')
      setNewLabel('')
      await load()
      setMessage(
        `${r.replaced ? 'Token actualizado' : 'Cuenta agregada'}: ${r.accounts.map((a) => `@${a.username ?? a.label}`).join(', ')}`
      )
    })
  }

  const removeAccount = (a: Account) =>
    run(`rm-${a.id}`, async () => {
      if (!confirm(`¿Eliminar ${a.label} (@${a.username})? También se borran sus posts guardados.`)) return
      await json(await fetch(`/api/admin/social/accounts?id=${a.id}`, { method: 'DELETE' }))
      await load()
    })

  const editVoice = (a: Account) => {
    const next = prompt(`Voz para captions de IA (@${a.username ?? a.label}). Vacío = voz por defecto.`, a.caption_voice ?? '')
    if (next === null) return
    return run(`voice-${a.id}`, async () => {
      await json(
        await fetch('/api/admin/social/accounts', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: a.id, captionVoice: next }),
        })
      )
      await load()
      setMessage('Voz actualizada.')
    })
  }

  const hostLabel = (a: Account) => {
    if (a.platform === 'tiktok') return 'open.tiktokapis.com · access token auto-refreshes'
    if (a.platform === 'youtube') return 'googleapis.com/youtube · refresh token encrypted'
    if (a.api_host === 'facebook') return 'graph.facebook.com'
    return 'graph.instagram.com'
  }

  return (
    <div className="space-y-6">
      {message ? <p className="text-sm border border-border rounded p-3">{message}</p> : null}

      <Card>
        <CardHeader>
          <CardTitle>Cuentas</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {accounts.length === 0 ? <p className="text-sm text-muted-foreground">Aún no hay cuentas conectadas.</p> : null}
          <ul className="space-y-2">
            {accounts.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center gap-3 text-sm">
                <Badge variant="outline">{a.platform}</Badge>
                <span className="font-semibold">{a.label}</span>
                <span className="text-muted-foreground">@{a.username}</span>
                <span className="text-muted-foreground">
                  {hostLabel(a)}
                  {a.platform === 'tiktok' || a.platform === 'youtube' ? null : (
                    <> · token expires {a.token_expires_at ? new Date(a.token_expires_at).toLocaleDateString() : 'never / unknown'}</>
                  )}
                </span>
                {!a.is_active ? <Badge className="bg-zinc-600">desactivada</Badge> : null}
                {a.needs_reconnect ? <Badge className="bg-amber-600">necesita reconectar</Badge> : null}
                <span className="ml-auto flex gap-2">
                  {a.platform === 'youtube' ? (
                    <a
                      href="/api/admin/youtube/connect"
                      className="inline-flex items-center rounded border border-border px-2 py-1 text-xs hover:bg-muted"
                    >
                      Reconectar
                    </a>
                  ) : null}
                  {(a.api_host === 'instagram' && a.token_expires_at) || a.platform === 'tiktok' || a.platform === 'youtube' ? (
                    <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => refreshToken(a.id)}>
                      refrescar token
                    </Button>
                  ) : null}
                  <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => toggleAccount(a)}>
                    {a.is_active ? 'desactivar' : 'activar'}
                  </Button>
                  <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => editVoice(a)} title={a.caption_voice ?? ''}>
                    {a.caption_voice ? 'editar voz' : 'definir voz'}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => removeAccount(a)}>
                    eliminar
                  </Button>
                </span>
              </li>
            ))}
          </ul>
          {encryptionConfigured && tiktokConfigured ? (
            <div className="border-t border-border pt-4">
              <a href="/api/admin/social/tiktok/connect" className="inline-flex items-center rounded border border-border px-3 py-1.5 text-sm hover:bg-muted">
                Conectar TikTok
              </a>
              <p className="text-xs text-muted-foreground mt-1">Abre TikTok para autorizar publicaciones; reconectar el mismo usuario actualiza sus tokens.</p>
            </div>
          ) : null}
          {encryptionConfigured ? (
            <div className="border-t border-border pt-4">
              {youtubeConfigured ? (
                <>
                  <a href="/api/admin/youtube/connect" className="inline-flex items-center rounded border border-border px-3 py-1.5 text-sm hover:bg-muted">
                    Conectar YouTube
                  </a>
                  <p className="text-xs text-muted-foreground mt-1">
                    Abre Google para autorizar subidas al canal de YouTube. Reconectar el mismo canal actualiza el refresh token.
                  </p>
                </>
              ) : (
                <p className="text-sm text-yellow-600">
                  Falta configurar GOOGLE_YOUTUBE_CLIENT_ID / GOOGLE_YOUTUBE_CLIENT_SECRET en Vercel para conectar YouTube.
                </p>
              )}
            </div>
          ) : null}
          {encryptionConfigured ? (
            <form onSubmit={addAccount} className="space-y-2 border-t border-border pt-4">
              <p className="text-sm font-semibold">Agregar cuenta</p>
              <p className="text-xs text-muted-foreground">
                Pega un token de acceso de Instagram (Meta → Instagram API → Generar tokens de acceso). Si la cuenta ya existe, se
                reemplaza su token. Si no se detecta la cuenta automáticamente, escribe su Instagram account ID.
              </p>
              <div className="grid gap-2 md:grid-cols-[180px_1fr_200px_auto] items-end">
                <div className="space-y-1">
                  <Label htmlFor="label">Nombre (opcional)</Label>
                  <Input id="label" value={newLabel} onChange={(e) => setNewLabel(e.target.value)} placeholder="GAVEHO AI" />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="token">Token de acceso</Label>
                  <Input
                    id="token"
                    type="password"
                    autoComplete="off"
                    value={newToken}
                    onChange={(e) => setNewToken(e.target.value)}
                    placeholder="IG… o EA…"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="igid">Instagram account ID (opcional)</Label>
                  <Input
                    id="igid"
                    inputMode="numeric"
                    value={newIgId}
                    onChange={(e) => setNewIgId(e.target.value.replace(/\D/g, ''))}
                    placeholder="1784…"
                  />
                </div>
                <Button type="submit" disabled={busy !== null || !newToken.trim()}>
                  {busy === 'add' ? <Loader2 className="h-4 w-4 animate-spin" /> : null} Agregar cuenta
                </Button>
              </div>
            </form>
          ) : (
            <p className="text-sm text-yellow-500">
              Falta SOCIAL_TOKEN_ENCRYPTION_KEY (32 bytes en base64: openssl rand -base64 32). Configúrala en Vercel para agregar cuentas.
            </p>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
