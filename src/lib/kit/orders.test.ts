import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import type { KitEmailResult } from './email'
import {
  fulfillPaidCheckoutSession,
  isKitCheckoutSession,
  setKitOrdersDepsForTests,
  type KitOrder,
  type PaidCheckoutSession,
} from './orders'

type Store = { rows: KitOrder[]; insertAttempts: number }

const KIT_PRICE_ID = 'price_kit_agentes_test'
const previousPriceId = process.env.STRIPE_KIT_PRICE_ID
process.env.STRIPE_KIT_PRICE_ID = KIT_PRICE_ID

function clone(order: KitOrder): KitOrder {
  return { ...order }
}

function memoryAdmin(store: Store) {
  return {
    from(table: string) {
      assert.equal(table, 'gaveho_kit_orders')
      const filters: Array<{ col: string; op: 'eq' | 'is'; value: unknown }> = []
      let patch: Record<string, unknown> | null = null
      let mode: 'select' | 'insert' | 'update' = 'select'
      let insertRow: Record<string, unknown> | null = null

      const matches = (row: KitOrder) =>
        filters.every((f) => {
          const current = row[f.col as keyof KitOrder]
          if (f.op === 'is') return current === f.value
          return current === f.value
        })

      const api = {
        select() {
          return api
        },
        insert(row: Record<string, unknown>) {
          mode = 'insert'
          insertRow = row
          return api
        },
        update(values: Record<string, unknown>) {
          mode = 'update'
          patch = values
          return api
        },
        eq(col: string, value: unknown) {
          filters.push({ col, op: 'eq', value })
          return api
        },
        is(col: string, value: unknown) {
          filters.push({ col, op: 'is', value })
          return api
        },
        async maybeSingle() {
          if (mode === 'update' && patch) {
            const row = store.rows.find(matches)
            if (!row) return { data: null, error: null }
            Object.assign(row, patch)
            return { data: clone(row), error: null }
          }
          const row = store.rows.find(matches) ?? null
          return { data: row ? clone(row) : null, error: null }
        },
        async single() {
          if (mode !== 'insert' || !insertRow) return { data: null, error: { message: 'bad insert' } }
          store.insertAttempts += 1
          const sessionId = String(insertRow.stripe_session_id)
          if (store.rows.some((r) => r.stripe_session_id === sessionId)) {
            return { data: null, error: { code: '23505', message: 'duplicate' } }
          }
          const created: KitOrder = {
            id: `ord_${store.rows.length + 1}`,
            stripe_session_id: sessionId,
            stripe_payment_intent_id: (insertRow.stripe_payment_intent_id as string | null) ?? null,
            email: String(insertRow.email),
            amount_cents: Number(insertRow.amount_cents),
            currency: String(insertRow.currency),
            status: String(insertRow.status),
            download_token: String(insertRow.download_token),
            delivered_at: null,
            created_at: '2026-12-18T00:00:00.000Z',
            updated_at: '2026-12-18T00:00:00.000Z',
          }
          store.rows.push(created)
          return { data: clone(created), error: null }
        },
        then(
          resolve: (value: { data: KitOrder | null; error: null }) => unknown,
          reject?: (reason: unknown) => unknown,
        ) {
          const run = async () => {
            if (mode === 'update' && patch) {
              const row = store.rows.find(matches)
              if (row) Object.assign(row, patch)
              return { data: row ? clone(row) : null, error: null }
            }
            const row = store.rows.find(matches) ?? null
            return { data: row ? clone(row) : null, error: null }
          }
          return run().then(resolve, reject)
        },
      }
      return api
    },
  }
}

const paidSession: PaidCheckoutSession = {
  id: 'cs_test_abc123XYZ',
  mode: 'payment',
  payment_status: 'paid',
  customer_details: { email: 'Buyer@Example.com' },
  amount_total: 3900,
  currency: 'usd',
  payment_intent: 'pi_test_1',
  metadata: { product: 'gaveho-kit-agentes' },
  line_items: { data: [{ price: { id: KIT_PRICE_ID } }] },
}

function withDeps(store: Store, sendOrderEmail: (opts: { to: string; accessUrl: string }) => Promise<KitEmailResult>) {
  setKitOrdersDepsForTests({
    admin: () => memoryAdmin(store) as never,
    sendOrderEmail,
  })
}

afterEach(() => {
  setKitOrdersDepsForTests(null)
  process.env.STRIPE_KIT_PRICE_ID = KIT_PRICE_ID
})

test.after(() => {
  if (previousPriceId === undefined) delete process.env.STRIPE_KIT_PRICE_ID
  else process.env.STRIPE_KIT_PRICE_ID = previousPriceId
})

test('fulfillPaidCheckoutSession rejects unpaid or non-payment sessions', async () => {
  await assert.rejects(() =>
    fulfillPaidCheckoutSession({ ...paidSession, payment_status: 'unpaid' }),
  )
  await assert.rejects(() => fulfillPaidCheckoutSession({ ...paidSession, mode: 'subscription' }))
  await assert.rejects(() => fulfillPaidCheckoutSession({ ...paidSession, id: 'pi_123' }))
})

test('fulfillment is idempotent and does not replace the download token', async () => {
  const store: Store = { rows: [], insertAttempts: 0 }
  const emails: string[] = []
  withDeps(store, async ({ accessUrl }) => {
    emails.push(accessUrl)
    return { sent: true }
  })

  const first = await fulfillPaidCheckoutSession(paidSession)
  const second = await fulfillPaidCheckoutSession(paidSession)
  assert.equal(store.rows.length, 1)
  assert.equal(first.download_token, second.download_token)
  assert.equal(emails.length, 1)
  assert.match(emails[0] ?? '', /\/kit\/acceso\//)
  assert.ok(second.delivered_at)
})

test('unique-violation race re-fetches the existing row', async () => {
  const store: Store = { rows: [], insertAttempts: 0 }
  const emails: string[] = []
  const admin = memoryAdmin(store)
  const originalFrom = admin.from.bind(admin)

  setKitOrdersDepsForTests({
    admin: () =>
      ({
        from(table: string) {
          const chain = originalFrom(table)
          const originalMaybeSingle = chain.maybeSingle.bind(chain)
          let lookups = 0
          chain.maybeSingle = async () => {
            lookups += 1
            // First lookup pretends the row is missing so both callers try to insert.
            if (lookups === 1 && store.rows.length === 0) return { data: null, error: null }
            return originalMaybeSingle()
          }
          return chain
        },
      }) as never,
    sendOrderEmail: async ({ to }) => {
      emails.push(to)
      return { sent: true }
    },
  })

  const [a, b] = await Promise.all([
    fulfillPaidCheckoutSession(paidSession),
    fulfillPaidCheckoutSession(paidSession),
  ])
  assert.equal(store.rows.length, 1)
  assert.equal(a.download_token, b.download_token)
  assert.equal(emails.length, 1)
})

test('failed email releases the delivery claim so a retry can send', async () => {
  const store: Store = { rows: [], insertAttempts: 0 }
  let attempts = 0
  withDeps(store, async () => {
    attempts += 1
    if (attempts === 1) return { sent: false, reason: 'down' }
    return { sent: true }
  })

  const first = await fulfillPaidCheckoutSession(paidSession)
  assert.equal(first.delivered_at, null)
  const second = await fulfillPaidCheckoutSession(paidSession)
  assert.ok(second.delivered_at)
  assert.equal(attempts, 2)
})

test('isKitCheckoutSession rejects foreign product metadata', () => {
  const foreign = { ...paidSession, metadata: { product: 'cadenza-plan' } }
  assert.equal(isKitCheckoutSession(foreign, KIT_PRICE_ID), false)
  assert.equal(isKitCheckoutSession({ ...paidSession, metadata: {} }, KIT_PRICE_ID), false)
})

test('fulfillPaidCheckoutSession rejects foreign product metadata', async () => {
  const store: Store = { rows: [], insertAttempts: 0 }
  withDeps(store, async () => ({ sent: true }))
  await assert.rejects(() =>
    fulfillPaidCheckoutSession({ ...paidSession, metadata: { product: 'cadenza-plan' } }),
  )
  assert.equal(store.rows.length, 0)
})

test('isKitCheckoutSession rejects a mismatched price id', () => {
  const wrongPrice = {
    ...paidSession,
    line_items: { data: [{ price: { id: 'price_other_product' } }] },
  }
  assert.equal(isKitCheckoutSession(wrongPrice, KIT_PRICE_ID), false)
  assert.equal(isKitCheckoutSession(paidSession, ''), false)
  assert.equal(isKitCheckoutSession(paidSession, null), false)
})

test('fulfillPaidCheckoutSession rejects a mismatched price id', async () => {
  const store: Store = { rows: [], insertAttempts: 0 }
  withDeps(store, async () => ({ sent: true }))
  await assert.rejects(() =>
    fulfillPaidCheckoutSession({
      ...paidSession,
      line_items: { data: [{ price: { id: 'price_other_product' } }] },
    }),
  )
  assert.equal(store.rows.length, 0)
})

test('fulfillPaidCheckoutSession fails closed when STRIPE_KIT_PRICE_ID is unset', async () => {
  delete process.env.STRIPE_KIT_PRICE_ID
  const store: Store = { rows: [], insertAttempts: 0 }
  withDeps(store, async () => ({ sent: true }))
  await assert.rejects(() => fulfillPaidCheckoutSession(paidSession))
  assert.equal(store.rows.length, 0)
})

test('no_payment_required 100% coupon sessions fulfill like paid orders', async () => {
  const store: Store = { rows: [], insertAttempts: 0 }
  const emails: string[] = []
  withDeps(store, async ({ to }) => {
    emails.push(to)
    return { sent: true }
  })

  const couponSession: PaidCheckoutSession = {
    ...paidSession,
    payment_status: 'no_payment_required',
    amount_total: 0,
    payment_intent: null,
  }
  assert.equal(isKitCheckoutSession(couponSession, KIT_PRICE_ID), true)
  const order = await fulfillPaidCheckoutSession(couponSession)
  assert.equal(store.rows.length, 1)
  assert.equal(order.amount_cents, 0)
  assert.equal(order.status, 'paid')
  assert.ok(order.delivered_at)
  assert.equal(emails.length, 1)
})

test('requireEmailDelivery throws when the order email fails to send', async () => {
  const store: Store = { rows: [], insertAttempts: 0 }
  withDeps(store, async () => ({ sent: false, reason: 'down' }))

  await assert.rejects(
    () => fulfillPaidCheckoutSession(paidSession, { requireEmailDelivery: true }),
    /email delivery failed/i,
  )
  assert.equal(store.rows.length, 1)
  assert.equal(store.rows[0]?.delivered_at, null)
})
