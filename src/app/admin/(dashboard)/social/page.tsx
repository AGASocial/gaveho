import { SocialPublisher } from '@/components/admin/social-publisher'
import { SocialTabs } from '@/components/admin/social-tabs'

export const dynamic = 'force-dynamic'

export default function AdminSocialPage() {
  return (
    <main className="container mx-auto max-w-6xl px-4 py-8">
      <h1 className="text-2xl font-bold mb-6">Publicaciones</h1>
      <SocialTabs />
      <SocialPublisher />
    </main>
  )
}
