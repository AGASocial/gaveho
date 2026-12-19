import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import Stripe from 'stripe'
import {
  fulfillPaidCheckoutSession,
  KIT_PRODUCT_ID,
  type KitOrder,
  type PaidCheckoutSession,
} from '@/lib/kit/orders'
import { resetStripeClientForTests } from '@/lib/kit/stripe'
import { setStripeWebhookDepsForTests } from '@/lib/kit/stripe-webhook'
import { POST } from './route'

const KIT_PRICE_ID = 'price_kit_agentes_test'
const WEBHOOK_SECRET = 'whsec_test_kit_webhook'
const previousSecretKey = process.env.STRIPE_SECRET_KEY
const previousWebhookSecret = process.env.STRIPE_WEBHOOK_SECRET
const previousPriceId = process.env.STRIPE_KIT_PRICE_ID

process.env.STRIPE_SECRET_KEY = 'sk_test_webhook_unit'
process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET
process.env.STRIPE_KIT_PRICE_ID = KIT_PRICE_ID
resetStripeClientForTests()

const paidSession: PaidCheckoutSession = {
  id: 'cs_test_webhookABC123',
  mode: 'payment',
  payment_status: 'paid',
  customer_details: { email: 'buyer@example.com' },
  amount_total: 3900,
  currency: 'usd',
  payment_intent: 'pi_test_webhook',
  metadata: { product: KIT_PRODUCT_ID },
  line_items: { data: [{ price: { id: KIT_PRICE_ID } }] },
}

function stripeClient() {
  return new Stripe(process.env.STRIPE_SECRET_KEY ?? 'sk_test_webhook_unit')
}

function signedRequest(event: { type: string; data: { object: PaidCheckoutSession } }) {
  const payload = JSON.stringify({
    id: 'evt_test_webhook',
    object: 'event',
    ...event,
  })
  const signature = stripeClient().webhooks.generateTestHeaderString({
    payload,
    secret: WEBHOOK_SECRET,
  })
  return new Request('http://localhost/api/stripe/webhook', {
    method: 'POST',
    headers: { 'stripe-signature': signature },
    body: payload,
  })
}

function withWebhookDeps(opts: {
  retrieve?: (sessionId: string) => Promise<PaidCheckoutSession | null>
  fulfill?: typeof fulfillPaidCheckoutSession
}) {
  setStripeWebhookDepsForTests({
    retrieveCheckoutSession: opts.retrieve ?? (async () => paidSession),
    fulfillPaidCheckoutSession:
      opts.fulfill ??
      (async () =>
        ({
          id: 'ord_1',
          stripe_session_id: paidSession.id,
          stripe_payment_intent_id: 'pi_test_webhook',
          email: 'buyer@example.com',
          amount_cents: 3900,
          currency: 'usd',
          status: 'paid',
          download_token: 'token',
          delivered_at: '2026-12-18T00:00:00.000Z',
          created_at: '2026-12-18T00:00:00.000Z',
          updated_at: '2026-12-18T00:00:00.000Z',
        }) satisfies KitOrder),
  })
}

afterEach(() => {
  setStripeWebhookDepsForTests(null)
  process.env.STRIPE_SECRET_KEY = 'sk_test_webhook_unit'
  process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET
  process.env.STRIPE_KIT_PRICE_ID = KIT_PRICE_ID
  resetStripeClientForTests()
})

test.after(() => {
  setStripeWebhookDepsForTests(null)
  if (previousSecretKey === undefined) delete process.env.STRIPE_SECRET_KEY
  else process.env.STRIPE_SECRET_KEY = previousSecretKey
  if (previousWebhookSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET
  else process.env.STRIPE_WEBHOOK_SECRET = previousWebhookSecret
  if (previousPriceId === undefined) delete process.env.STRIPE_KIT_PRICE_ID
  else process.env.STRIPE_KIT_PRICE_ID = previousPriceId
  resetStripeClientForTests()
})

for (const type of ['checkout.session.completed', 'checkout.session.async_payment_succeeded'] as const) {
  test(`${type} fulfills a paid kit session with product and price isolation`, async () => {
    const fulfilled: PaidCheckoutSession[] = []
    withWebhookDeps({
      retrieve: async (sessionId) => {
        assert.equal(sessionId, paidSession.id)
        return paidSession
      },
      fulfill: async (session, options) => {
        fulfilled.push(session)
        assert.equal(options?.requireEmailDelivery, true)
        return {
          id: 'ord_1',
          stripe_session_id: session.id,
          stripe_payment_intent_id: 'pi_test_webhook',
          email: 'buyer@example.com',
          amount_cents: 3900,
          currency: 'usd',
          status: 'paid',
          download_token: 'token',
          delivered_at: '2026-12-18T00:00:00.000Z',
          created_at: '2026-12-18T00:00:00.000Z',
          updated_at: '2026-12-18T00:00:00.000Z',
        }
      },
    })

    const response = await POST(signedRequest({ type, data: { object: paidSession } }))
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { received: true })
    assert.equal(fulfilled.length, 1)
    assert.equal(fulfilled[0]?.id, paidSession.id)
  })

  test(`${type} ignores unpaid delayed sessions until payment settles`, async () => {
    let retrieved = 0
    let fulfilled = 0
    withWebhookDeps({
      retrieve: async () => {
        retrieved += 1
        return paidSession
      },
      fulfill: async () => {
        fulfilled += 1
        throw new Error('should not fulfill unpaid sessions')
      },
    })

    const unpaid = { ...paidSession, payment_status: 'unpaid' }
    const response = await POST(signedRequest({ type, data: { object: unpaid } }))
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { received: true, ignored: true })
    assert.equal(retrieved, 0)
    assert.equal(fulfilled, 0)
  })

  test(`${type} ignores foreign product metadata`, async () => {
    let fulfilled = 0
    withWebhookDeps({
      fulfill: async () => {
        fulfilled += 1
        throw new Error('should not fulfill a foreign product')
      },
    })

    const foreign = { ...paidSession, metadata: { product: 'cadenza-plan' } }
    const response = await POST(signedRequest({ type, data: { object: foreign } }))
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { received: true, ignored: true })
    assert.equal(fulfilled, 0)
  })

  test(`${type} ignores a mismatched kit price after expanding line items`, async () => {
    let fulfilled = 0
    withWebhookDeps({
      retrieve: async () => ({
        ...paidSession,
        line_items: { data: [{ price: { id: 'price_other_product' } }] },
      }),
      fulfill: async () => {
        fulfilled += 1
        throw new Error('should not fulfill a mismatched price')
      },
    })

    const response = await POST(signedRequest({ type, data: { object: paidSession } }))
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { received: true, ignored: true })
    assert.equal(fulfilled, 0)
  })
}

test('unrelated Stripe events are acknowledged without fulfillment', async () => {
  let fulfilled = 0
  withWebhookDeps({
    fulfill: async () => {
      fulfilled += 1
      throw new Error('should not fulfill unrelated events')
    },
  })

  const response = await POST(
    signedRequest({
      type: 'checkout.session.async_payment_failed',
      data: { object: paidSession },
    }),
  )
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { received: true })
  assert.equal(fulfilled, 0)
})
