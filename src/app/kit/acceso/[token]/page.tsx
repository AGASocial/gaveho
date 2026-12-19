import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { KIT_VIDEOS, KIT_ZIP_CONTENTS, KIT_CONTACT_EMAIL } from '@/lib/kit/copy'
import { getPaidOrderByToken } from '@/lib/kit/orders'
import { isValidDownloadToken } from '@/lib/kit/validation'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  title: 'Acceso al kit',
  robots: { index: false, follow: false },
}

export default async function KitAccesoPage({
  params,
}: {
  params: Promise<{ token: string }>
}) {
  const { token } = await params
  if (!isValidDownloadToken(token)) notFound()

  let order
  try {
    order = await getPaidOrderByToken(token)
  } catch (err) {
    console.error('[kit/acceso] lookup failed:', err instanceof Error ? err.message : 'unknown')
    notFound()
  }
  if (!order) notFound()

  const downloadHref = `/api/kit/download?token=${encodeURIComponent(token)}`

  return (
    <div className="space-y-10 max-w-3xl">
      <section className="space-y-4">
        <div className="text-sm text-cyan-700 dark:text-cyan-500 font-mono">
          <span className="text-emerald-600 dark:text-emerald-500">▸</span> cat acceso/kit.md
        </div>
        <h1 className="text-3xl md:text-4xl font-bold text-gray-900 dark:text-gray-100">
          Kit de Agentes con Grok Bot
        </h1>
        <p className="text-gray-700 dark:text-gray-300 leading-relaxed">
          Tu acceso está activo. Descarga el ZIP y vuelve a esta página cuando quieras: la URL no cambia.
        </p>
        <a
          href={downloadHref}
          className="inline-flex items-center px-5 py-2.5 bg-emerald-700 hover:bg-emerald-600 dark:bg-emerald-600 dark:hover:bg-emerald-500 text-white font-semibold"
        >
          Descargar el Kit completo (.zip — Guía + 3 Plantillas en PDF y Markdown)
        </a>
      </section>

      <section className="space-y-3">
        <h2 className="text-xl font-semibold text-gray-900 dark:text-gray-100">Dentro del ZIP</h2>
        <ul className="space-y-2 text-sm text-gray-700 dark:text-gray-300">
          {KIT_ZIP_CONTENTS.map((item) => (
            <li key={item}>· {item}</li>
          ))}
        </ul>
      </section>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold text-gray-900 dark:text-gray-100">Videos paso a paso</h2>
        <ol className="space-y-3">
          {KIT_VIDEOS.map((title, index) => (
            <li
              key={title}
              className="border-2 border-emerald-600/30 dark:border-emerald-500/30 bg-gray-50 dark:bg-black/40 p-4 space-y-2"
            >
              <p className="font-mono text-xs text-cyan-700 dark:text-cyan-500">Video {index + 1}</p>
              <p className="font-semibold text-gray-900 dark:text-gray-100">{title}</p>
              <p className="text-sm text-gray-600 dark:text-gray-400">Próximamente — se desbloquean aquí mismo</p>
            </li>
          ))}
        </ol>
      </section>

      <p className="text-sm text-gray-500 dark:text-gray-400">
        ¿Problemas con el acceso? Escribe a{' '}
        <a href={`mailto:${KIT_CONTACT_EMAIL}`} className="text-cyan-800 dark:text-cyan-400 underline">
          {KIT_CONTACT_EMAIL}
        </a>
        .
      </p>
    </div>
  )
}
