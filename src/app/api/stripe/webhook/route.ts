import { NextResponse } from 'next/server'
import {
  fulfillPaidCheckoutSession,
  isKitCheckoutSession,
  KIT_PRODUCT_ID,
  retrieveCheckoutSession,
  type PaidCheckoutSession,
} from '@/lib/kit/orders'
import { getStripe, getStripeKitPriceId, getStripeWebhookSecret, isStripeConfigured } from '@/lib/kit/stripe'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

function settledPayment(status: string | null | undefined): boolean {
  return status === 'paid' || status === 'no_payment_required'
}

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
    if (session.metadata?.product !== KIT_PRODUCT_ID) {
      return NextResponse.json({ received: true, ignored: true })
    }
    if (session.mode !== 'payment' || !settledPayment(session.payment_status)) {
      return NextResponse.json({ received: true, ignored: true })
    }

    try {
      const expectedPriceId = getStripeKitPriceId()
      if (!expectedPriceId) {
        throw new Error('STRIPE_KIT_PRICE_ID is not configured.')
      }
      const expanded = await retrieveCheckoutSession(session.id)
      if (!expanded) {
        throw new Error('Could not retrieve checkout session.')
      }
      if (!isKitCheckoutSession(expanded, expectedPriceId)) {
        return NextResponse.json({ received: true, ignored: true })
      }
      await fulfillPaidCheckoutSession(expanded, { requireEmailDelivery: true })
    } catch (err) {
      console.error('[stripe/webhook] fulfillment failed:', err instanceof Error ? err.message : 'unknown')
      return NextResponse.json({ error: 'Fulfillment failed.' }, { status: 500 })
    }
  }

  return NextResponse.json({ received: true })
}
