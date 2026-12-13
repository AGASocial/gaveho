import { NextResponse } from 'next/server'
import { noStoreHeaders, requireAdminApi } from '@/lib/admin/auth'
import { loadPostInsightHistory, loadPostMetadata } from '@/lib/social/rendimiento-data'
import { isRendimientoPostId } from '@/lib/social/rendimiento-shared'

export const dynamic = 'force-dynamic'

/** Lazy-load snapshot history + full metadata when a Rendimiento row is expanded. */
export async function GET(request: Request) {
  const guard = await requireAdminApi()
  if (guard instanceof NextResponse) return guard

  const postId = new URL(request.url).searchParams.get('post_id')?.trim() ?? ''
  if (!isRendimientoPostId(postId)) {
    return NextResponse.json({ error: 'post_id inválido' }, { status: 400, headers: noStoreHeaders })
  }

  try {
    const [history, metadata] = await Promise.all([
      loadPostInsightHistory(postId),
      loadPostMetadata(postId),
    ])
    return NextResponse.json({ history, metadata }, { headers: noStoreHeaders })
  } catch (err) {
    console.error('[admin insights-history] failed:', err instanceof Error ? err.message : err)
    return NextResponse.json(
      { error: 'No se pudo cargar el historial.' },
      { status: 500, headers: noStoreHeaders },
    )
  }
}
