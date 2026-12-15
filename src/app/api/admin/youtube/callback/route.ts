import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { cookies } from 'next/headers'
import { noStoreHeaders, requireAdminApi } from '@/lib/admin/auth'
import { supabaseAdmin } from '@/lib/supabase'
import { isUndefinedColumnError } from '@/lib/supabase-errors'
import { exchangeYouTubeCode, fetchMyYouTubeChannel, YOUTUBE_STATE_COOKIE, youtubeConfig } from '@/lib/social/youtube'
import { autoGrantYouTubeToGavehoAgent, youtubeTokenColumns } from '@/lib/social/youtube-store'

export const dynamic = 'force-dynamic'

function done(query: string) {
  const site = youtubeConfig().site
  const res = NextResponse.redirect(new URL(`/admin/social/settings?${query}`, site), {
    headers: noStoreHeaders,
  })
  res.cookies.set(YOUTUBE_STATE_COOKIE, '', {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/api/admin/youtube',
    maxAge: 0,
  })
  return res
}

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

// GET ?code=&state= (or ?error=) — Google redirects here after consent.
export async function GET(request: Request) {
  const admin = await requireAdminApi()
  if (admin instanceof NextResponse) return admin
  const params = new URL(request.url).searchParams
  const expected = (await cookies()).get(YOUTUBE_STATE_COOKIE)?.value ?? ''
  const state = params.get('state') ?? ''
  if (!expected || !state || !safeEqual(expected, state)) return done('youtube_error=invalid_state')
  const oauthError = params.get('error')
  if (oauthError) return done(`youtube_error=${encodeURIComponent(oauthError.slice(0, 60))}`)
  const code = params.get('code')
  if (!code) return done('youtube_error=missing_code')
  const config = youtubeConfig()
  if (!config.configured) return done('youtube_error=not_configured')

  try {
    const tokens = await exchangeYouTubeCode(code, config.redirectUri)
    if (!tokens.refreshToken) {
      // prompt=consent + access_type=offline should always return a refresh token; without it we cannot stay connected.
      return done('youtube_error=missing_refresh_token')
    }
    const channel = await fetchMyYouTubeChannel(tokens.accessToken)
    const db = supabaseAdmin()
    const { data: existing } = await db
      .from('gaveho_social_accounts')
      .select('id,label')
      .eq('platform', 'youtube')
      .eq('ig_user_id', channel.channelId)
      .maybeSingle()

    const baseRow = {
      platform: 'youtube' as const,
      api_host: 'youtube' as const,
      ig_user_id: channel.channelId,
      username: channel.title,
      label: existing?.label ?? `YouTube ${channel.title}`,
      ...(existing ? {} : { is_active: true }),
    }
    let { data: upserted, error } = await db
      .from('gaveho_social_accounts')
      .upsert(
        { ...baseRow, ...youtubeTokenColumns(tokens) },
        { onConflict: 'platform,ig_user_id' },
      )
      .select('id')
      .maybeSingle<{ id: string }>()
    if (
      error &&
      isUndefinedColumnError(error) &&
      (error.message ?? '').toLowerCase().includes('needs_reconnect')
    ) {
      console.warn('[social/youtube/callback] needs_reconnect column missing; upserting without it')
      const retry = await db
        .from('gaveho_social_accounts')
        .upsert(
          { ...baseRow, ...youtubeTokenColumns(tokens, null, { includeNeedsReconnect: false }) },
          { onConflict: 'platform,ig_user_id' },
        )
        .select('id')
        .maybeSingle<{ id: string }>()
      upserted = retry.data
      error = retry.error
    }

    if (error || !upserted?.id) {
      console.error('[social/youtube/callback] upsert failed:', error?.message ?? 'no id')
      return done('youtube_error=save_failed')
    }

    // Auto-grant only the GAVEHO Agent key (never Cadenza / others). Failures are non-fatal.
    try {
      await autoGrantYouTubeToGavehoAgent(upserted.id)
    } catch (e) {
      console.error('[social/youtube/callback] auto-grant skipped:', e instanceof Error ? e.message : 'unknown')
    }

    return done('youtube=connected')
  } catch (e) {
    console.error('[social/youtube/callback] failed:', e instanceof Error ? e.message : 'unknown')
    return done('youtube_error=exchange_failed')
  }
}
