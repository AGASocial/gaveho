import { NextResponse } from 'next/server'
import {
  createSignedKitUrl,
  getPaidOrderByToken,
  KIT_PAID_FILENAME,
  KIT_PAID_OBJECT,
} from '@/lib/kit/orders'
import { checkKitRateLimit, kitClientIp } from '@/lib/kit/ratelimit'
import { isValidDownloadToken } from '@/lib/kit/validation'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const secureHeaders = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
}

function json(status: number, body: unknown, extra?: Record<string, string>) {
  return NextResponse.json(body, { status, headers: { ...secureHeaders, ...extra } })
}

function isTrustedSignedDownloadUrl(signedUrl: string): boolean {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  if (!supabaseUrl) return false
  try {
    const signed = new URL(signedUrl)
    const expected = new URL(supabaseUrl)
    return signed.protocol === 'https:' && signed.hostname === expected.hostname
  } catch {
    return false
  }
}

export async function GET(request: Request) {
  const limit = await checkKitRateLimit('download', kitClientIp(request))
  if (!limit.ok) return json(limit.status, { error: limit.error }, limit.headers)

  const token = new URL(request.url).searchParams.get('token')
  if (!isValidDownloadToken(token)) {
    return json(404, { error: 'No encontrado.' }, limit.headers)
  }

  try {
    const order = await getPaidOrderByToken(token)
    if (!order) return json(404, { error: 'No encontrado.' }, limit.headers)

    const signedUrl = await createSignedKitUrl(KIT_PAID_OBJECT, 120, KIT_PAID_FILENAME)
    if (!isTrustedSignedDownloadUrl(signedUrl)) {
      console.error('[kit/download] signed URL host is not the configured Supabase host')
      return json(500, { error: 'No pudimos preparar la descarga.' }, limit.headers)
    }
    const response = NextResponse.redirect(signedUrl, 302)
    response.headers.set('Cache-Control', 'no-store')
    response.headers.set('Referrer-Policy', 'no-referrer')
    if (limit.headers) {
      for (const [key, value] of Object.entries(limit.headers)) {
        response.headers.set(key, value)
      }
    }
    return response
  } catch (err) {
    console.error('[kit/download] failed:', err instanceof Error ? err.message : 'unknown')
    return json(500, { error: 'No pudimos preparar la descarga.' }, limit.headers)
  }
}
