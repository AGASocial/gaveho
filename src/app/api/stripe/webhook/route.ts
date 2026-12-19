import { NextResponse } from 'next/server'
import { type PaidCheckoutSession } from '@/lib/kit/orders'
import { getStripe, getStripeWebhookSecret, isStripeConfigured } from '@/lib/kit/stripe'
import {
  fulfillKitCheckoutFromWebhook,
  isCheckoutFulfillmentEvent,
} from '@/lib/kit/stripe-webhook'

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

  if (isCheckoutFulfillmentEvent(event.type)) {
    const session = event.data.object as PaidCheckoutSession
    try {
      const result = await fulfillKitCheckoutFromWebhook(session)
      if (result === 'ignored') {
        return NextResponse.json({ received: true, ignored: true })
      }
    } catch (err) {
      console.error('[stripe/webhook] fulfillment failed:', err instanceof Error ? err.message : 'unknown')
      return NextResponse.json({ error: 'Fulfillment failed.' }, { status: 500 })
    }
  }

  return NextResponse.json({ received: true })
}
