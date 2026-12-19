import { randomBytes } from 'node:crypto'
import { siteBaseUrl } from '@/lib/blog/validation'
import { supabaseAdmin } from '@/lib/supabase'
import { sendKitOrderEmail } from './email'
import { getStripe, getStripeKitPriceId, isStripeConfigured } from './stripe'
import { isValidCheckoutSessionId, parseEmail } from './validation'

export const KIT_BUCKET = 'gaveho-kit'
export const KIT_PAID_OBJECT = 'paid/kit-de-agentes-grok-bot.zip'
export const KIT_FREE_OBJECT = 'free/plantilla-gratis-resumen-diario.pdf'
export const KIT_PAID_FILENAME = 'kit-de-agentes-grok-bot.zip'
export const KIT_FREE_FILENAME = 'plantilla-gratis-resumen-diario.pdf'
export const KIT_PRODUCT_ID = 'gaveho-kit-agentes'

const CHECKOUT_LINE_ITEM_EXPAND = ['line_items.data.price'] as const

export type KitOrder = {
  id: string
  stripe_session_id: string
  stripe_payment_intent_id: string | null
  email: string
  amount_cents: number
  currency: string
  status: string
  download_token: string
  delivered_at: string | null
  created_at: string
  updated_at: string
}

export type PaidCheckoutSession = {
  id: string
  mode?: string | null
  payment_status?: string | null
  customer_email?: string | null
  customer_details?: { email?: string | null } | null
  amount_total?: number | null
  currency?: string | null
  payment_intent?: string | { id?: string } | null
  metadata?: { product?: string | null } | null
  line_items?: {
    data?: Array<{ price?: { id?: string | null } | string | null }> | null
  } | null
}

export type FulfillPaidCheckoutOptions = {
  requireEmailDelivery?: boolean
}

type AdminClient = ReturnType<typeof supabaseAdmin>
type SendOrderEmail = typeof sendKitOrderEmail

let getAdmin: () => AdminClient = supabaseAdmin
let sendOrderEmail: SendOrderEmail = sendKitOrderEmail
let nowIso: () => string = () => new Date().toISOString()

export function setKitOrdersDepsForTests(opts: {
  admin?: (() => AdminClient) | null
  sendOrderEmail?: SendOrderEmail | null
  nowIso?: (() => string) | null
} | null) {
  getAdmin = opts?.admin ?? supabaseAdmin
  sendOrderEmail = opts?.sendOrderEmail ?? sendKitOrderEmail
  nowIso = opts?.nowIso ?? (() => new Date().toISOString())
}

/** 32 random bytes, base64url — 43 characters, URL-safe. */
export function generateDownloadToken(): string {
  return randomBytes(32).toString('base64url')
}

function paymentIntentId(value: PaidCheckoutSession['payment_intent']): string | null {
  if (!value) return null
  if (typeof value === 'string') return value
  return value.id ?? null
}

function sessionEmail(session: PaidCheckoutSession): string | null {
  const raw = session.customer_details?.email || session.customer_email
  const parsed = parseEmail(raw ?? '')
  return parsed.ok ? parsed.email : null
}

function isSettledPaymentStatus(status: string | null | undefined): boolean {
  return status === 'paid' || status === 'no_payment_required'
}

function lineItemPriceId(price: { id?: string | null } | string | null | undefined): string | null {
  if (!price) return null
  if (typeof price === 'string') return price
  return price.id ?? null
}

/**
 * Fail-closed check that a Checkout Session is this kit's one-time purchase.
 * Requires expanded line items so the configured Stripe price id can be verified.
 */
export function isKitCheckoutSession(
  session: PaidCheckoutSession | null | undefined,
  expectedPriceId: string | null | undefined,
): boolean {
  if (!session?.id?.startsWith('cs_')) return false
  if (session.mode !== 'payment') return false
  if (!isSettledPaymentStatus(session.payment_status)) return false
  if (session.metadata?.product !== KIT_PRODUCT_ID) return false
  if (!expectedPriceId) return false
  const items = session.line_items?.data
  if (!items?.length) return false
  return items.some((item) => lineItemPriceId(item.price) === expectedPriceId)
}

function isUniqueViolation(error: { code?: string } | null | undefined): boolean {
  return error?.code === '23505'
}

async function fetchOrderBySessionId(sessionId: string): Promise<KitOrder | null> {
  const { data, error } = await getAdmin()
    .from('gaveho_kit_orders')
    .select('*')
    .eq('stripe_session_id', sessionId)
    .maybeSingle()
  if (error) throw new Error('Could not look up kit order.')
  return (data as KitOrder | null) ?? null
}

export async function getPaidOrderBySessionId(sessionId: string): Promise<KitOrder | null> {
  if (!isValidCheckoutSessionId(sessionId)) return null
  const order = await fetchOrderBySessionId(sessionId)
  if (!order || order.status !== 'paid') return null
  return order
}

export async function getPaidOrderByToken(token: string): Promise<KitOrder | null> {
  const { data, error } = await getAdmin()
    .from('gaveho_kit_orders')
    .select('*')
    .eq('download_token', token)
    .eq('status', 'paid')
    .maybeSingle()
  if (error) throw new Error('Could not look up kit order.')
  return (data as KitOrder | null) ?? null
}

async function resolvePaidSession(session: PaidCheckoutSession): Promise<PaidCheckoutSession> {
  if (sessionEmail(session) || !isStripeConfigured()) return session
  try {
    const full = await getStripe().checkout.sessions.retrieve(session.id, {
      expand: [...CHECKOUT_LINE_ITEM_EXPAND],
    })
    return full as PaidCheckoutSession
  } catch (err) {
    console.error('[kit/orders] could not refresh checkout session:', err instanceof Error ? err.message : 'unknown')
    return session
  }
}

async function insertOrder(session: PaidCheckoutSession, email: string): Promise<KitOrder> {
  const row = {
    stripe_session_id: session.id,
    stripe_payment_intent_id: paymentIntentId(session.payment_intent),
    email,
    amount_cents: session.amount_total ?? 0,
    currency: (session.currency ?? 'usd').toLowerCase(),
    status: 'paid',
    download_token: generateDownloadToken(),
  }
  const { data, error } = await getAdmin().from('gaveho_kit_orders').insert(row).select('*').single()
  if (!error && data) return data as KitOrder
  if (isUniqueViolation(error)) {
    const existing = await fetchOrderBySessionId(session.id)
    if (existing) return existing
  }
  throw new Error('Could not create kit order.')
}

async function claimDelivery(orderId: string): Promise<KitOrder | null> {
  const stamped = nowIso()
  const { data, error } = await getAdmin()
    .from('gaveho_kit_orders')
    .update({ delivered_at: stamped, updated_at: stamped })
    .eq('id', orderId)
    .is('delivered_at', null)
    .select('*')
    .maybeSingle()
  if (error) throw new Error('Could not mark kit order as delivered.')
  return (data as KitOrder | null) ?? null
}

async function releaseDeliveryClaim(orderId: string): Promise<void> {
  const { error } = await getAdmin()
    .from('gaveho_kit_orders')
    .update({ delivered_at: null, updated_at: nowIso() })
    .eq('id', orderId)
  if (error) {
    console.error('[kit/orders] could not release delivery claim')
  }
}

/**
 * Idempotent fulfillment shared by the Stripe webhook and /kit/gracias.
 * Does not overwrite an existing download_token or delivered_at.
 */
export async function fulfillPaidCheckoutSession(
  session: PaidCheckoutSession,
  options?: FulfillPaidCheckoutOptions,
): Promise<KitOrder> {
  const expectedPriceId = getStripeKitPriceId()
  if (!expectedPriceId || !isKitCheckoutSession(session, expectedPriceId)) {
    throw new Error('Checkout session is not a paid kit order.')
  }
  if (!isValidCheckoutSessionId(session.id)) {
    throw new Error('Checkout session id is invalid.')
  }

  const resolved = await resolvePaidSession(session)
  const email = sessionEmail(resolved)
  if (!email) throw new Error('Checkout session is missing a buyer email.')

  let order = await fetchOrderBySessionId(resolved.id)
  if (!order) {
    order = await insertOrder(resolved, email)
  }

  if (order.delivered_at) return order

  const claimed = await claimDelivery(order.id)
  if (!claimed) {
    const latest = await fetchOrderBySessionId(resolved.id)
    return latest ?? order
  }

  const accessUrl = `${siteBaseUrl()}/kit/acceso/${claimed.download_token}`
  const result = await sendOrderEmail({ to: claimed.email, accessUrl })
  if (!result.sent) {
    await releaseDeliveryClaim(claimed.id)
    const latest = await fetchOrderBySessionId(resolved.id)
    const unresolved = latest ?? { ...claimed, delivered_at: null }
    if (options?.requireEmailDelivery && unresolved.delivered_at === null) {
      throw new Error('Kit order email delivery failed.')
    }
    return unresolved
  }

  return claimed
}

export async function createSignedKitUrl(
  objectPath: string,
  expiresInSeconds: number,
  downloadFilename: string,
): Promise<string> {
  const { data, error } = await getAdmin()
    .storage.from(KIT_BUCKET)
    .createSignedUrl(objectPath, expiresInSeconds, { download: downloadFilename })
  if (error || !data?.signedUrl) {
    throw new Error('Could not create a signed download URL.')
  }
  return data.signedUrl
}

export async function retrieveCheckoutSession(sessionId: string): Promise<PaidCheckoutSession | null> {
  if (!isStripeConfigured() || !isValidCheckoutSessionId(sessionId)) return null
  try {
    const session = await getStripe().checkout.sessions.retrieve(sessionId, {
      expand: [...CHECKOUT_LINE_ITEM_EXPAND],
    })
    return session as PaidCheckoutSession
  } catch (err) {
    console.error('[kit/orders] Stripe session retrieve failed:', err instanceof Error ? err.message : 'unknown')
    return null
  }
}
