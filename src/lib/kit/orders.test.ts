import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  fulfillPaidCheckoutSession,
  setKitOrdersDepsForTests,
  type KitOrder,
  type PaidCheckoutSession,
} from './orders'

type Store = { rows: KitOrder[]; insertAttempts: number }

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
}

afterEach(() => {
  setKitOrdersDepsForTests(null)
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
  setKitOrdersDepsForTests({
    admin: () => memoryAdmin(store) as never,
    sendOrderEmail: async ({ accessUrl }) => {
      emails.push(accessUrl)
      return { sent: true }
    },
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
  setKitOrdersDepsForTests({
    admin: () => memoryAdmin(store) as never,
    sendOrderEmail: async () => {
      attempts += 1
      if (attempts === 1) return { sent: false, reason: 'down' }
      return { sent: true }
    },
  })

  const first = await fulfillPaidCheckoutSession(paidSession)
  assert.equal(first.delivered_at, null)
  const second = await fulfillPaidCheckoutSession(paidSession)
  assert.ok(second.delivered_at)
  assert.equal(attempts, 2)
})
