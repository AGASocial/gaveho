import Link from 'next/link'

export function KitHomeHighlight() {
  return (
    <section className="space-y-6">
      <div className="text-sm text-cyan-700 dark:text-cyan-500 font-mono">
        <span className="text-emerald-600 dark:text-emerald-500">▸</span> cat kit-de-agentes.md
      </div>
      <div className="relative border-2 border-emerald-600/30 dark:border-emerald-500/30 bg-gray-50 dark:bg-black/40 p-5 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <h2 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Kit de Agentes con Grok Bot</h2>
          <span className="text-xs px-2 py-1 border-2 border-emerald-600/50 dark:border-emerald-500/50 text-emerald-700 dark:text-emerald-400">
            NUEVO
          </span>
        </div>
        <p className="text-sm text-gray-700 dark:text-gray-300 leading-relaxed max-w-2xl">
          Aprende a montar agentes que trabajan por ti: contenido, resúmenes diarios y seguimiento de leads. Guía,
          plantillas listas para copiar y 4 videos paso a paso.
        </p>
        <Link
          href="/kit"
          className="block border border-emerald-600/20 dark:border-emerald-500/20 bg-white dark:bg-black/70 p-4 font-mono text-xs space-y-1 hover:border-cyan-600/50 transition-colors"
        >
          <p className="text-cyan-700 dark:text-cyan-400">demo · 2–3 min · próximamente</p>
          <p className="text-gray-500">$ pegar instrucciones → resultado → rutina activa</p>
        </Link>
        <div className="flex flex-wrap gap-3">
          <Link
            href="/kit"
            className="inline-flex items-center gap-2 px-5 py-2.5 bg-emerald-700 hover:bg-emerald-600 dark:bg-emerald-600 dark:hover:bg-emerald-500 text-white font-semibold transition-colors"
          >
            Ver el kit — $39
          </Link>
          <Link
            href="/kit#gratis"
            className="inline-flex items-center gap-2 px-5 py-2.5 border-2 border-cyan-700 hover:border-cyan-600 dark:border-cyan-500/60 dark:hover:border-cyan-400 text-cyan-800 dark:text-cyan-400 font-semibold transition-colors"
          >
            Plantilla gratis
          </Link>
        </div>
      </div>
    </section>
  )
}
