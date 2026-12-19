import type { Metadata } from 'next'
import { KitLanding } from '@/components/kit/kit-landing'

export const metadata: Metadata = {
  title: 'Kit de Agentes con Grok Bot',
  description:
    'Monta agentes que trabajan por ti: contenido, resúmenes diarios y seguimiento de leads. Guía, plantillas listas para copiar y 4 videos. $39 USD, pago único.',
  openGraph: {
    title: 'Kit de Agentes con Grok Bot',
    description:
      'Guía, plantillas y videos para montar agentes con Grok Bot. Pago único de $39 USD. En español.',
    locale: 'es_ES',
    type: 'website',
  },
}

export default function KitPage() {
  return <KitLanding />
}
