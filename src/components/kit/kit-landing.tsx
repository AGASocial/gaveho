import Link from 'next/link'
import { CheckoutButton } from '@/components/kit/checkout-button'
import { LeadForm } from '@/components/kit/lead-form'
import { KIT_CONTACT_EMAIL, KIT_VIDEOS } from '@/lib/kit/copy'

const includes = [
  {
    title: 'Guía práctica: Kit de Agentes con Grok Bot',
    body: 'El método paso a paso para pasar de una tarea repetida a un agente que trabaja solo: memoria, rutinas, skills, conectores, errores comunes y aprobaciones.',
  },
  {
    title: 'Plantilla: Flujo de contenido y redes',
    body: 'Un agente que investiga, escribe guiones y captions, prepara el brief visual y te lo deja listo para aprobar.',
  },
  {
    title: 'Plantilla: Investigación y resumen diario',
    body: 'Tu resumen de la mañana, corto, con fuentes, que recuerda tus intereses y se queda callado si no hay nada nuevo.',
  },
  {
    title: 'Plantilla: Seguimiento de leads y tareas',
    body: 'Revisa correo, calendario y mensajes, detecta quién espera respuesta y te deja borradores listos para aprobar.',
  },
  {
    title: '4 videos cortos con Gabriel (5–8 min cada uno)',
    body: KIT_VIDEOS.map((title) => `· ${title}`).join('\n'),
  },
]

const faqs = [
  { q: '¿Necesito saber programar?', a: 'No. Todo se hace hablándole a Grok Bot en español, copiando y ajustando plantillas.' },
  { q: '¿El kit incluye Grok Bot?', a: 'No. El kit es la guía, las plantillas y los videos. Necesitas tu propia cuenta de Grok Bot.' },
  {
    q: '¿En qué formato recibo el kit?',
    a: 'Documentos descargables (PDF y Markdown) en un ZIP, y acceso a los videos en tu página privada. Te llega el acceso justo después de pagar y también por correo.',
  },
  { q: '¿Sirve si nunca he usado agentes?', a: 'Sí. El Video 1 y la guía empiezan desde cero.' },
  {
    q: '¿Puedo usar las plantillas para mi negocio?',
    a: 'Sí, puedes usarlas y adaptarlas para tu trabajo o tu negocio. No está permitido revenderlas ni redistribuirlas.',
  },
  { q: '¿Cuánto tiempo toma montar un agente?', a: 'El primero, alrededor de 10 a 30 minutos. Los siguientes te toman menos.' },
  {
    q: '¿Los agentes publican o envían cosas sin preguntarme?',
    a: 'Las plantillas están pensadas para que tú apruebes lo que sale hacia afuera. Tú decides si luego autorizas algo automático.',
  },
  { q: '¿Cómo pago?', a: 'Con tarjeta, a través de Stripe. Es un pago único de $39 USD.' },
  {
    q: '¿Tengo una duda o problema con el acceso?',
    a: `Escríbeme a ${KIT_CONTACT_EMAIL} y te ayudo.`,
  },
]

function SectionLabel({ children }: { children: string }) {
  return (
    <div className="text-sm text-cyan-700 dark:text-cyan-500 font-mono">
      <span className="text-emerald-600 dark:text-emerald-500">▸</span> {children}
    </div>
  )
}

function DemoFrame({ title, lines }: { title: string; lines: string[] }) {
  return (
    <div className="border-2 border-emerald-600/30 dark:border-emerald-500/30 bg-gray-50 dark:bg-black/40 p-4 space-y-3">
      <div className="flex items-center justify-between gap-2 text-xs font-mono text-emerald-700 dark:text-emerald-400">
        <span>{title}</span>
        <span className="text-cyan-700 dark:text-cyan-500">Próximamente</span>
      </div>
      <div className="border border-emerald-600/20 dark:border-emerald-500/20 bg-white dark:bg-black/60 p-3 space-y-1.5 font-mono text-xs text-gray-600 dark:text-gray-400">
        {lines.map((line) => (
          <p key={line}>{line}</p>
        ))}
        <p className="text-emerald-600 dark:text-emerald-500">█</p>
      </div>
    </div>
  )
}

export function KitLanding() {
  return (
    <div className="space-y-16">
      <section className="space-y-6">
        <div className="text-sm text-emerald-500 dark:text-emerald-500 font-mono">
          <span className="animate-pulse">▸</span> NUEVO · GAVEHO
        </div>
        <div className="space-y-4">
          <h1 className="text-4xl md:text-5xl font-bold text-gray-900 dark:text-gray-100 leading-tight">
            Kit de Agentes con Grok Bot
          </h1>
          <p className="text-gray-700 dark:text-gray-300 leading-relaxed max-w-2xl">
            Monta agentes que trabajan por ti: investigan, preparan tu contenido y te dejan los seguimientos listos. Con
            plantillas listas para copiar y videos paso a paso. Todo con una sola herramienta.
          </p>
        </div>
        <div className="flex flex-wrap gap-3 pt-2">
          <CheckoutButton />
          <a
            href="#gratis"
            className="inline-flex items-center gap-2 px-5 py-2.5 border-2 border-cyan-700 hover:border-cyan-600 dark:border-cyan-500/60 dark:hover:border-cyan-400 text-cyan-800 dark:text-cyan-400 hover:text-cyan-700 dark:hover:text-cyan-300 font-semibold transition-colors"
          >
            Descarga la plantilla gratis
          </a>
        </div>
        <p className="text-sm text-gray-600 dark:text-gray-400">Pago único · Acceso inmediato · En español</p>
      </section>

      <section className="space-y-6">
        <SectionLabel>play demo.mp4</SectionLabel>
        <h2 className="text-2xl font-bold text-gray-900 dark:text-gray-100">No te lo cuento, te lo muestro</h2>
        <p className="text-gray-700 dark:text-gray-300 leading-relaxed max-w-2xl">
          Así se ve un agente real: le das instrucciones, hace el trabajo, lo corriges una vez y le pones horario. Desde
          ahí, trabaja solo.
        </p>
        <div className="border-2 border-cyan-700/40 dark:border-cyan-500/40 bg-gray-50 dark:bg-black/50 p-5 space-y-4">
          <div className="flex items-center justify-between gap-3 text-xs font-mono">
            <span className="text-emerald-700 dark:text-emerald-400">demo · video 1</span>
            <span className="text-cyan-700 dark:text-cyan-400">Demo de 2–3 min · Próximamente</span>
          </div>
          <div className="aspect-video border border-emerald-600/20 dark:border-emerald-500/20 bg-white dark:bg-black/70 p-4 flex flex-col justify-end gap-2 font-mono text-sm">
            <p className="text-gray-500">$ pegar instrucciones</p>
            <p className="text-cyan-700 dark:text-cyan-400">▸ resultado del agente</p>
            <p className="text-emerald-700 dark:text-emerald-400">▸ rutina activa</p>
          </div>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            El clip cubre pegar instrucciones, ver el resultado y dejar la rutina activa.
          </p>
        </div>
        <div className="grid gap-4 sm:grid-cols-3">
          <DemoFrame
            title="Resumen diario"
            lines={['$ resumen --hoy', 'fuentes: 4', 'nada nuevo: silencio']}
          />
          <DemoFrame
            title="Contenido y redes"
            lines={['$ paquete --semana', 'guion + caption', 'listo para aprobar']}
          />
          <DemoFrame
            title="Seguimiento de leads"
            lines={['$ pendientes', 'quién espera respuesta', 'borrador listo']}
          />
        </div>
      </section>

      <section className="space-y-4">
        <SectionLabel>cat problema.md</SectionLabel>
        <h2 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Usar IA no es lo mismo que tener un agente</h2>
        <div className="space-y-3 text-gray-700 dark:text-gray-300 leading-relaxed max-w-2xl">
          <p>
            Preguntarle cosas a la IA está bien, pero sigues siendo tú quien copia, pega, recuerda y revisa todos los
            días.
          </p>
          <p>
            Un agente es distinto: tiene un trabajo, se acuerda de cómo te gusta, tiene horario y entra a tus
            herramientas. Tú revisas y apruebas.
          </p>
        </div>
      </section>

      <section className="space-y-6">
        <SectionLabel>ls kit/</SectionLabel>
        <h2 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Qué viene dentro</h2>
        <ol className="space-y-4">
          {includes.map((item, index) => (
            <li
              key={item.title}
              className="border-2 border-emerald-600/30 dark:border-emerald-500/30 bg-gray-50 dark:bg-black/40 p-5 space-y-2"
            >
              <p className="text-xs font-mono text-cyan-700 dark:text-cyan-500">0{index + 1}</p>
              <h3 className="font-semibold text-gray-900 dark:text-gray-100">{item.title}</h3>
              <p className="text-sm text-gray-700 dark:text-gray-300 leading-relaxed whitespace-pre-line">{item.body}</p>
            </li>
          ))}
        </ol>
        <p className="text-sm text-gray-600 dark:text-gray-400">
          Formato: documentos descargables (PDF y Markdown) + videos en tu página privada de acceso.
        </p>
      </section>

      <section className="space-y-6">
        <SectionLabel>cat pasos.md</SectionLabel>
        <h2 className="text-2xl font-bold text-gray-900 dark:text-gray-100">En tres pasos</h2>
        <ol className="grid gap-4 sm:grid-cols-3">
          {[
            { n: '1', t: 'Copia', d: 'la plantilla del flujo que necesitas.' },
            { n: '2', t: 'Ajústala', d: 'a tus temas, tu tono y tus herramientas.' },
            { n: '3', t: 'Ponle horario', d: 'y deja que el agente trabaje mientras tú apruebas lo importante.' },
          ].map((step) => (
            <li key={step.n} className="border-2 border-emerald-600/30 dark:border-emerald-500/30 p-5 space-y-2">
              <p className="font-mono text-emerald-700 dark:text-emerald-400">{step.n}.</p>
              <p className="text-gray-800 dark:text-gray-200">
                <strong>{step.t}</strong> {step.d}
              </p>
            </li>
          ))}
        </ol>
      </section>

      <section className="grid gap-6 sm:grid-cols-2">
        <div className="space-y-3 border-2 border-emerald-600/30 dark:border-emerald-500/30 p-5">
          <h2 className="text-xl font-bold text-gray-900 dark:text-gray-100">Es para ti si:</h2>
          <ul className="space-y-2 text-sm text-gray-700 dark:text-gray-300">
            <li>· Ya usas IA, pero sientes que sigues haciendo todo a mano.</li>
            <li>· Tienes tareas que repites cada día o cada semana.</li>
            <li>· Creas contenido, sigues temas de tu industria o atiendes clientes.</li>
            <li>· Quieres algo práctico, en español y sin armar diez herramientas.</li>
          </ul>
        </div>
        <div className="space-y-3 border-2 border-cyan-700/30 dark:border-cyan-500/30 p-5">
          <h2 className="text-xl font-bold text-gray-900 dark:text-gray-100">No es para ti si:</h2>
          <ul className="space-y-2 text-sm text-gray-700 dark:text-gray-300">
            <li>· Buscas aprender a programar agentes desde código.</li>
            <li>· Quieres una herramienta que haga todo sin que revises nada.</li>
            <li>· Esperas resultados de negocio garantizados sin poner de tu parte.</li>
          </ul>
        </div>
      </section>

      <section id="gratis" className="space-y-4 scroll-mt-24 border-2 border-cyan-700/40 dark:border-cyan-500/40 p-6">
        <SectionLabel>mail plantilla-gratis</SectionLabel>
        <h2 className="text-2xl font-bold text-gray-900 dark:text-gray-100">
          Empieza gratis: tu primer agente de resumen diario en 10 minutos
        </h2>
        <p className="text-gray-700 dark:text-gray-300 leading-relaxed max-w-2xl">
          Déjame tu correo y te mando la plantilla gratis para montar tu primer agente con Grok Bot hoy mismo.
        </p>
        <LeadForm />
      </section>

      <section className="space-y-4 border-2 border-emerald-600/40 dark:border-emerald-500/40 bg-gray-50 dark:bg-black/40 p-6">
        <SectionLabel>checkout --once</SectionLabel>
        <h2 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Kit de Agentes con Grok Bot</h2>
        <p className="text-lg text-cyan-700 dark:text-cyan-400 font-semibold">$39 USD · pago único</p>
        <ul className="space-y-1 text-sm text-gray-700 dark:text-gray-300">
          <li>· Guía práctica</li>
          <li>· 3 plantillas listas para copiar</li>
          <li>· 4 videos paso a paso</li>
          <li>· Acceso inmediato después del pago</li>
        </ul>
        <CheckoutButton label="Comprar el kit — $39" />
        <p className="text-xs text-gray-500 dark:text-gray-400">
          Pago seguro con Stripe. Al pagar, recibes el acceso en pantalla y por correo.
        </p>
      </section>

      <section className="space-y-4">
        <SectionLabel>whoami</SectionLabel>
        <h2 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Hola, soy Gabriel</h2>
        <p className="text-gray-700 dark:text-gray-300 leading-relaxed max-w-2xl">
          Soy ingeniero de software y construyo agentes de IA todos los días para GAVEHO y otros proyectos: contenido,
          resúmenes, seguimiento y más. Este kit es exactamente la forma en que yo los monto, explicada para que
          cualquiera pueda hacerlo.
        </p>
      </section>

      <section className="space-y-6">
        <SectionLabel>man kit</SectionLabel>
        <h2 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Preguntas frecuentes</h2>
        <div className="space-y-4">
          {faqs.map((item) => (
            <div key={item.q} className="space-y-1 border-b border-gray-300 dark:border-border/20 pb-4">
              <h3 className="font-semibold text-gray-900 dark:text-gray-100">{item.q}</h3>
              <p className="text-sm text-gray-700 dark:text-gray-300 leading-relaxed">{item.a}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="space-y-4">
        <SectionLabel>run agente</SectionLabel>
        <h2 className="text-2xl font-bold text-gray-900 dark:text-gray-100">
          Deja de hacer a mano lo que un agente puede hacer por ti
        </h2>
        <p className="text-gray-700 dark:text-gray-300 leading-relaxed max-w-2xl">
          Empieza con un agente esta semana. El kit te da el método, las plantillas y los videos para lograrlo.
        </p>
        <div className="flex flex-wrap items-center gap-4">
          <CheckoutButton />
          <Link href="#gratis" className="text-sm text-cyan-800 dark:text-cyan-400 underline hover:text-cyan-700">
            O empieza gratis con la plantilla de resumen diario
          </Link>
        </div>
      </section>
    </div>
  )
}
