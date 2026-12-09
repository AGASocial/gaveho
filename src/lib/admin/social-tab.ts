/** Exact-match active tab for social admin nav (so /admin/social/settings ≠ Publicaciones). */
export type SocialTabHref = '/admin/social' | '/admin/rendimiento' | '/admin/social/settings'

export function isSocialTabActive(pathname: string, href: SocialTabHref): boolean {
  return pathname === href
}
