import { NextResponse } from 'next/server'
import { noStoreHeaders, requireAdminApi } from '@/lib/admin/auth'
import { loadPostInsightHistory } from '@/lib/social/rendimiento-data'
import { isRendimientoPostId } from '@/lib/social/rendimiento-shared'

export const dynamic = 'force-dynamic'

/** Lazy-load snapshot history for one post when a Rendimiento row is expanded. */
export async function GET(request: Request) {
  const guard = await requireAdminApi()
  if (guard instanceof NextResponse) return guard

  const postId = new URL(request.url).searchParams.get('post_id')?.trim() ?? ''
  if (!isRendimientoPostId(postId)) {
    return NextResponse.json({ error: 'post_id inválido' }, { status: 400, headers: noStoreHeaders })
  }

  try {
    const history = await loadPostInsightHistory(postId)
    return NextResponse.json({ history }, { headers: noStoreHeaders })
  } catch (err) {
    console.error('[admin insights-history] failed:', err instanceof Error ? err.message : err)
    return NextResponse.json(
      { error: 'No se pudo cargar el historial.' },
      { status: 500, headers: noStoreHeaders },
    )
  }
}
