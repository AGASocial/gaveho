import { NextResponse } from 'next/server'
import { fulfillPaidCheckoutSession, type PaidCheckoutSession } from '@/lib/kit/orders'
import { getStripe, getStripeWebhookSecret, isStripeConfigured } from '@/lib/kit/stripe'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

export async function POST(request: Request) {
  const webhookSecret = getStripeWebhookSecret()
  if (!isStripeConfigured() || !webhookSecret) {
    return NextResponse.json({ error: 'Webhook no configurado.' }, { status: 400 })
  }

  const signature = request.headers.get('stripe-signature')
  if (!signature) {
    return NextResponse.json({ error: 'Firma ausente.' }, { status: 400 })
  }

  const rawBody = await request.text()
  let event
  try {
    event = getStripe().webhooks.constructEvent(rawBody, signature, webhookSecret)
  } catch {
    return NextResponse.json({ error: 'Firma inválida.' }, { status: 400 })
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object as PaidCheckoutSession
    if (session.payment_status === 'paid') {
      try {
        await fulfillPaidCheckoutSession(session)
      } catch (err) {
        console.error('[stripe/webhook] fulfillment failed:', err instanceof Error ? err.message : 'unknown')
        return NextResponse.json({ error: 'Fulfillment failed.' }, { status: 500 })
      }
    }
  }

  return NextResponse.json({ received: true })
}
