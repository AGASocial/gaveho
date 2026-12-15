import { AgentKeys } from '@/components/admin/agent-keys'
import { SocialAccounts } from '@/components/admin/social-accounts'
import { SocialTabs } from '@/components/admin/social-tabs'

export const dynamic = 'force-dynamic'

export default function AdminSocialSettingsPage() {
  return (
    <main className="container mx-auto max-w-6xl px-4 py-8">
      <h1 className="text-2xl font-bold mb-6">Configuración</h1>
      <SocialTabs />
      <SocialAccounts
        encryptionConfigured={Boolean(process.env.SOCIAL_TOKEN_ENCRYPTION_KEY)}
        tiktokConfigured={Boolean(process.env.TIKTOK_CLIENT_KEY && process.env.TIKTOK_CLIENT_SECRET)}
        youtubeConfigured={Boolean(process.env.GOOGLE_YOUTUBE_CLIENT_ID && process.env.GOOGLE_YOUTUBE_CLIENT_SECRET)}
      />
      <AgentKeys />
    </main>
  )
}
