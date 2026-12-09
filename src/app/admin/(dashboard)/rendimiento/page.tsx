import { RendimientoDashboard } from '@/components/admin/rendimiento-dashboard'
import { SocialTabs } from '@/components/admin/social-tabs'
import { loadRendimientoData } from '@/lib/social/rendimiento-data'

export const dynamic = 'force-dynamic'

export default async function AdminRendimientoPage() {
  const data = await loadRendimientoData()
  return (
    <main className="container mx-auto max-w-[90rem] px-4 py-8">
      <SocialTabs />
      <RendimientoDashboard data={data} />
    </main>
  )
}
