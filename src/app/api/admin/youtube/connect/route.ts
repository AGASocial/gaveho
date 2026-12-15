import { randomBytes } from 'node:crypto'
import { NextResponse } from 'next/server'
import { noStoreHeaders, requireAdminApi } from '@/lib/admin/auth'
import { buildYouTubeAuthorizeUrl, YOUTUBE_STATE_COOKIE, youtubeConfig } from '@/lib/social/youtube'

export const dynamic = 'force-dynamic'

// GET — starts Google OAuth for YouTube upload. CSRF: random state in httpOnly cookie, verified in callback.
export async function GET(request: Request) {
  const guard = await requireAdminApi()
  if (guard instanceof NextResponse) return guard
  const config = youtubeConfig()
  if (!config.configured || !process.env.SOCIAL_TOKEN_ENCRYPTION_KEY) {
    return NextResponse.redirect(
      new URL('/admin/social/settings?youtube_error=not_configured', request.url),
      { headers: noStoreHeaders },
    )
  }
  const state = randomBytes(32).toString('base64url')
  const res = NextResponse.redirect(
    buildYouTubeAuthorizeUrl({ clientId: config.clientId, redirectUri: config.redirectUri, state }),
    { headers: noStoreHeaders },
  )
  res.cookies.set(YOUTUBE_STATE_COOKIE, state, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/api/admin/youtube',
    maxAge: 600,
  })
  return res
}
