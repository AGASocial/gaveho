import {
  fulfillPaidCheckoutSession,
  isKitCheckoutSession,
  KIT_PRODUCT_ID,
  retrieveCheckoutSession,
  type PaidCheckoutSession,
} from '@/lib/kit/orders'
import { getStripeKitPriceId } from '@/lib/kit/stripe'

const CHECKOUT_FULFILLMENT_EVENTS = new Set([
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
])

function settledPayment(status: string | null | undefined): boolean {
  return status === 'paid' || status === 'no_payment_required'
}

type StripeWebhookDeps = {
  retrieveCheckoutSession: typeof retrieveCheckoutSession
  fulfillPaidCheckoutSession: typeof fulfillPaidCheckoutSession
}

const defaultDeps: StripeWebhookDeps = {
  retrieveCheckoutSession,
  fulfillPaidCheckoutSession,
}

let deps: StripeWebhookDeps = defaultDeps

/** Test-only: swap fulfillment collaborators so webhook events can be asserted without Stripe. */
export function setStripeWebhookDepsForTests(next: StripeWebhookDeps | null) {
  deps = next ?? defaultDeps
}

export function isCheckoutFulfillmentEvent(type: string): boolean {
  return CHECKOUT_FULFILLMENT_EVENTS.has(type)
}

export type CheckoutFulfillmentResult = 'fulfilled' | 'ignored'

/**
 * Shared kit fulfillment for Checkout Session payment events.
 * Fail-closed on product metadata, one-time payment mode, settled status, and price id.
 */
export async function fulfillKitCheckoutFromWebhook(
  session: PaidCheckoutSession,
): Promise<CheckoutFulfillmentResult> {
  if (session.metadata?.product !== KIT_PRODUCT_ID) return 'ignored'
  if (session.mode !== 'payment' || !settledPayment(session.payment_status)) return 'ignored'

  const expectedPriceId = getStripeKitPriceId()
  if (!expectedPriceId) {
    throw new Error('STRIPE_KIT_PRICE_ID is not configured.')
  }
  const expanded = await deps.retrieveCheckoutSession(session.id)
  if (!expanded) {
    throw new Error('Could not retrieve checkout session.')
  }
  if (!isKitCheckoutSession(expanded, expectedPriceId)) return 'ignored'
  await deps.fulfillPaidCheckoutSession(expanded, { requireEmailDelivery: true })
  return 'fulfilled'
}
