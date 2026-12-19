'use client'

import { useState, type FormEvent } from 'react'

type Status = 'idle' | 'loading' | 'success' | 'error'

export function LeadForm() {
  const [email, setEmail] = useState('')
  const [status, setStatus] = useState<Status>('idle')
  const [message, setMessage] = useState<string | null>(null)
  const [downloadUrl, setDownloadUrl] = useState<string | null>(null)

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setStatus('loading')
    setMessage(null)
    setDownloadUrl(null)

    try {
      const res = await fetch('/api/kit/lead', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, source: 'kit_landing' }),
      })
      const data = (await res.json().catch(() => null)) as
        | { ok?: boolean; downloadUrl?: string; error?: string; emailSent?: boolean }
        | null

      if (res.status === 400) {
        setStatus('error')
        setMessage('Revisa el correo e inténtalo de nuevo.')
        return
      }
      if (!res.ok || !data?.ok || !data.downloadUrl) {
        setStatus('error')
        setMessage(data?.error || 'No pudimos enviar la plantilla. Revisa el correo e inténtalo de nuevo.')
        return
      }

      setDownloadUrl(data.downloadUrl)
      setStatus('success')
      setMessage(
        data.emailSent === false
          ? 'La plantilla está lista para descargar. El correo no salió; usa el botón de abajo.'
          : '¡Listo! Revisa tu correo: ahí tienes la plantilla. Si no la ves, mira en spam o promociones.',
      )
    } catch {
      setStatus('error')
      setMessage('No pudimos enviar la plantilla. Revisa el correo e inténtalo de nuevo.')
    }
  }

  return (
    <form onSubmit={onSubmit} className="space-y-4" noValidate>
      <label className="block space-y-2">
        <span className="text-sm text-gray-700 dark:text-gray-300">Tu correo</span>
        <input
          type="email"
          name="email"
          autoComplete="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          disabled={status === 'loading'}
          className="w-full border-2 border-emerald-600/40 dark:border-emerald-500/40 bg-white dark:bg-black/40 px-3 py-2.5 text-gray-900 dark:text-gray-100 outline-none focus:border-cyan-600 dark:focus:border-cyan-400"
          placeholder="tu@correo.com"
        />
      </label>
      <button
        type="submit"
        disabled={status === 'loading'}
        className="inline-flex items-center justify-center px-5 py-2.5 bg-emerald-700 hover:bg-emerald-600 dark:bg-emerald-600 dark:hover:bg-emerald-500 text-white font-semibold transition-colors disabled:opacity-60"
      >
        {status === 'loading' ? 'Enviando…' : 'Enviarme la plantilla'}
      </button>
      <p className="text-xs text-gray-500 dark:text-gray-400 leading-relaxed">
        Te mando la plantilla y, de vez en cuando, ideas prácticas sobre agentes. Puedes darte de baja cuando quieras.
      </p>
      {status === 'success' && message && (
        <div className="border-2 border-emerald-600/40 dark:border-emerald-500/40 bg-emerald-50 dark:bg-emerald-950/30 p-4 space-y-3" role="status">
          <p className="text-sm text-emerald-800 dark:text-emerald-300">{message}</p>
          {downloadUrl && (
            <a
              href={downloadUrl}
              className="inline-flex items-center px-4 py-2 border-2 border-cyan-700 dark:border-cyan-500/60 text-cyan-800 dark:text-cyan-400 font-semibold hover:border-cyan-600"
            >
              Descargar la plantilla ahora
            </a>
          )}
        </div>
      )}
      {status === 'error' && message && (
        <p className="text-sm text-red-700 dark:text-red-400" role="alert">
          {message}
        </p>
      )}
    </form>
  )
}
