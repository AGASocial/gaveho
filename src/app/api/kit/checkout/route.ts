import { NextResponse } from 'next/server'
import { siteBaseUrl } from '@/lib/blog/validation'
import { checkKitRateLimit, kitClientIp } from '@/lib/kit/ratelimit'
import { getStripe, getStripeKitPriceId, isStripeConfigured } from '@/lib/kit/stripe'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const noStore = { 'Cache-Control': 'no-store' }

function json(status: number, body: unknown, extra?: Record<string, string>) {
  return NextResponse.json(body, { status, headers: { ...noStore, ...extra } })
}

export async function POST(request: Request) {
  const limit = await checkKitRateLimit('write', kitClientIp(request))
  if (!limit.ok) return json(limit.status, { error: limit.error }, limit.headers)

  const priceId = getStripeKitPriceId()
  if (!isStripeConfigured() || !priceId) {
    return json(503, { error: 'Checkout temporalmente no disponible.' }, limit.headers)
  }

  try {
    const session = await getStripe().checkout.sessions.create({
      mode: 'payment',
      line_items: [{ price: priceId, quantity: 1 }],
      allow_promotion_codes: true,
      customer_creation: 'always',
      metadata: { product: 'gaveho-kit-agentes' },
      success_url: `${siteBaseUrl()}/kit/gracias?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${siteBaseUrl()}/kit`,
    })
    if (!session.url) {
      return json(502, { error: 'No pudimos abrir el checkout. Inténtalo de nuevo.' }, limit.headers)
    }
    return json(200, { url: session.url }, limit.headers)
  } catch (err) {
    console.error('[kit/checkout] failed:', err instanceof Error ? err.message : 'unknown')
    return json(502, { error: 'No pudimos abrir el checkout. Inténtalo de nuevo.' }, limit.headers)
  }
}
