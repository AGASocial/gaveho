import type { Metadata } from 'next'
import Link from 'next/link'
import {
  fulfillPaidCheckoutSession,
  getPaidOrderBySessionId,
  isKitCheckoutSession,
  retrieveCheckoutSession,
  type KitOrder,
} from '@/lib/kit/orders'
import { getStripeKitPriceId, isStripeConfigured } from '@/lib/kit/stripe'
import { isValidCheckoutSessionId } from '@/lib/kit/validation'
import { KIT_CONTACT_EMAIL } from '@/lib/kit/copy'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  title: 'Gracias por tu compra',
  robots: { index: false, follow: false },
}

type GraciasState =
  | { kind: 'missing' }
  | { kind: 'unpaid' }
  | { kind: 'pending' }
  | { kind: 'ready'; order: KitOrder }

function StatusCard({ title, body }: { title: string; body: string }) {
  return (
    <div className="space-y-6 max-w-2xl">
      <div className="text-sm text-cyan-700 dark:text-cyan-500 font-mono">
        <span className="text-emerald-600 dark:text-emerald-500">▸</span> checkout --status
      </div>
      <h1 className="text-3xl font-bold text-gray-900 dark:text-gray-100">{title}</h1>
      <p className="text-gray-700 dark:text-gray-300 leading-relaxed">{body}</p>
      <p className="text-sm">
        <Link href="/kit" className="text-cyan-800 dark:text-cyan-400 underline">
          Volver al kit
        </Link>
        <span className="mx-2 text-gray-400">·</span>
        <a href={`mailto:${KIT_CONTACT_EMAIL}`} className="text-cyan-800 dark:text-cyan-400 underline">
          {KIT_CONTACT_EMAIL}
        </a>
      </p>
    </div>
  )
}

async function resolveGraciasState(sessionId: string | undefined): Promise<GraciasState> {
  if (!sessionId || !isValidCheckoutSessionId(sessionId)) return { kind: 'missing' }

  try {
    let order = await getPaidOrderBySessionId(sessionId)
    if (!order && isStripeConfigured()) {
      const session = await retrieveCheckoutSession(sessionId)
      const expectedPriceId = getStripeKitPriceId()
      if (session && expectedPriceId && isKitCheckoutSession(session, expectedPriceId)) {
        order = await fulfillPaidCheckoutSession(session, { requireEmailDelivery: false })
      } else if (
        session &&
        session.payment_status !== 'paid' &&
        session.payment_status !== 'no_payment_required'
      ) {
        return { kind: 'unpaid' }
      }
    }
    if (!order) return { kind: 'pending' }
    return { kind: 'ready', order }
  } catch (err) {
    console.error('[kit/gracias] fulfillment failed:', err instanceof Error ? err.message : 'unknown')
    return { kind: 'pending' }
  }
}

export default async function KitGraciasPage({
  searchParams,
}: {
  searchParams: Promise<{ session_id?: string }>
}) {
  const { session_id: sessionId } = await searchParams
  const state = await resolveGraciasState(sessionId)

  if (state.kind === 'missing') {
    return (
      <StatusCard
        title="No encontramos esta compra"
        body="Si acabas de pagar, abre el enlace de confirmación o escribe a soporte con el correo que usaste en Stripe."
      />
    )
  }
  if (state.kind === 'unpaid') {
    return (
      <StatusCard
        title="El pago aún no está confirmado"
        body="Si acabas de pagar, recarga esta página en unos segundos. El acceso también llega por correo cuando Stripe confirma el cargo."
      />
    )
  }
  if (state.kind === 'pending') {
    return (
      <StatusCard
        title="Estamos confirmando tu pago"
        body="Si el cargo ya salió, recarga en unos segundos o revisa tu correo. Si el acceso no aparece, escríbenos."
      />
    )
  }

  return (
    <div className="space-y-6 max-w-2xl">
      <div className="text-sm text-cyan-700 dark:text-cyan-500 font-mono">
        <span className="text-emerald-600 dark:text-emerald-500">▸</span> checkout --ok
      </div>
      <h1 className="text-3xl font-bold text-gray-900 dark:text-gray-100">¡Gracias por tu compra!</h1>
      <p className="text-gray-700 dark:text-gray-300 leading-relaxed">Tu kit está listo.</p>
      <Link
        href={`/kit/acceso/${state.order.download_token}`}
        className="inline-flex items-center px-5 py-2.5 bg-emerald-700 hover:bg-emerald-600 dark:bg-emerald-600 dark:hover:bg-emerald-500 text-white font-semibold"
      >
        Descargar el kit
      </Link>
      <p className="text-sm text-gray-600 dark:text-gray-400">
        {state.order.delivered_at
          ? 'También te enviamos el acceso a tu correo.'
          : 'Guarda este enlace. Si el correo de acceso no llega, escríbenos y te ayudamos.'}
      </p>
    </div>
  )
}
