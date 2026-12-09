import { NextResponse } from 'next/server'
import { noStoreHeaders, requireAdminApi } from '@/lib/admin/auth'
import { InsightsSyncInProgressError, runInsightsSync } from '@/lib/social/insights-sync'

export const maxDuration = 300
export const dynamic = 'force-dynamic'

/** Manual "Actualizar ahora" from the Rendimiento admin page. */
export async function POST() {
  const guard = await requireAdminApi()
  if (guard instanceof NextResponse) return guard
  try {
    const summary = await runInsightsSync()
    return NextResponse.json(summary, { headers: noStoreHeaders })
  } catch (err) {
    if (err instanceof InsightsSyncInProgressError) {
      return NextResponse.json({ error: 'sincronización en curso' }, { status: 409, headers: noStoreHeaders })
    }
    console.error('[admin insights-sync] failed:', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'No se pudo actualizar el rendimiento.' }, { status: 500, headers: noStoreHeaders })
  }
}
