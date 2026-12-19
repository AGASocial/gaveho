'use client'

import { useState } from 'react'

const primaryClass =
  'inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-emerald-700 hover:bg-emerald-600 dark:bg-emerald-600 dark:hover:bg-emerald-500 text-white font-semibold transition-colors disabled:opacity-60 disabled:pointer-events-none'

function isStripeCheckoutUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname === 'checkout.stripe.com'
  } catch {
    return false
  }
}

export function CheckoutButton({
  label = 'Quiero el kit — $39',
  className = '',
}: {
  label?: string
  className?: string
}) {
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function startCheckout() {
    setLoading(true)
    setError(null)
    try {
      const res = await fetch('/api/kit/checkout', { method: 'POST' })
      const data = (await res.json().catch(() => null)) as { url?: string; error?: string } | null
      if (!res.ok || !data?.url || !isStripeCheckoutUrl(data.url)) {
        setError(data?.error || 'No pudimos abrir el checkout. Inténtalo de nuevo.')
        setLoading(false)
        return
      }
      window.location.assign(data.url)
    } catch {
      setError('No pudimos abrir el checkout. Inténtalo de nuevo.')
      setLoading(false)
    }
  }

  return (
    <div className="space-y-2">
      <button type="button" onClick={startCheckout} disabled={loading} className={`${primaryClass} ${className}`}>
        {loading ? 'Abriendo checkout…' : label}
      </button>
      {error && (
        <p className="text-sm text-red-700 dark:text-red-400" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}
