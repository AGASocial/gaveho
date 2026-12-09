'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { isSocialTabActive, type SocialTabHref } from '@/lib/admin/social-tab'

const TABS: { href: SocialTabHref; label: string }[] = [
  { href: '/admin/social', label: 'Publicaciones' },
  { href: '/admin/rendimiento', label: 'Rendimiento' },
  { href: '/admin/social/settings', label: 'Configuración' },
]

export function SocialTabs() {
  const pathname = usePathname()
  return (
    <nav className="flex gap-4 text-sm border-b border-border mb-6 pb-3" aria-label="Social">
      {TABS.map((tab) => {
        const active = isSocialTabActive(pathname, tab.href)
        return (
          <Link
            key={tab.href}
            href={tab.href}
            className={active ? 'text-green-500 underline' : 'text-muted-foreground hover:underline'}
            aria-current={active ? 'page' : undefined}
          >
            {tab.label}
          </Link>
        )
      })}
    </nav>
  )
}
