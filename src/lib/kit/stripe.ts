import Stripe from 'stripe'

let client: Stripe | null = null

/** True when the secret key needed to talk to Stripe is present. */
export function isStripeConfigured(): boolean {
  return Boolean(process.env.STRIPE_SECRET_KEY?.trim())
}

/**
 * Lazy Stripe client. Instantiated only at runtime so `next build` succeeds
 * when STRIPE_SECRET_KEY is absent.
 */
export function getStripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY?.trim()
  if (!key) {
    throw new Error('STRIPE_SECRET_KEY is not configured.')
  }
  if (!client) {
    client = new Stripe(key)
  }
  return client
}

export function getStripeKitPriceId(): string | null {
  const id = process.env.STRIPE_KIT_PRICE_ID?.trim()
  return id || null
}

export function getStripeWebhookSecret(): string | null {
  const secret = process.env.STRIPE_WEBHOOK_SECRET?.trim()
  return secret || null
}

/** Test-only: drop the cached client so env changes take effect. */
export function resetStripeClientForTests() {
  client = null
}
