import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { sendFreeTemplateEmail } from '@/lib/kit/email'
import {
  createSignedKitUrl,
  KIT_FREE_FILENAME,
  KIT_FREE_OBJECT,
} from '@/lib/kit/orders'
import { checkKitRateLimit, kitClientIp } from '@/lib/kit/ratelimit'
import { parseEmail, parseLeadSource } from '@/lib/kit/validation'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const noStore = { 'Cache-Control': 'no-store' }

function json(status: number, body: unknown, extra?: Record<string, string>) {
  return NextResponse.json(body, { status, headers: { ...noStore, ...extra } })
}

export async function POST(request: Request) {
  const limit = await checkKitRateLimit('write', kitClientIp(request))
  if (!limit.ok) return json(limit.status, { error: limit.error }, limit.headers)

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return json(400, { error: 'El cuerpo de la petición no es válido.' }, limit.headers)
  }

  const parsed = parseEmail(body.email)
  if (!parsed.ok) return json(400, { error: parsed.error }, limit.headers)

  const source = parseLeadSource(body.source)
  const now = new Date().toISOString()

  try {
    const { error } = await supabaseAdmin()
      .from('gaveho_kit_leads')
      .upsert(
        { email: parsed.email, source, consent: true, updated_at: now },
        { onConflict: 'email' },
      )
    if (error) {
      console.error('[kit/lead] upsert failed:', error.code)
      return json(500, { error: 'No pudimos enviar la plantilla. Inténtalo de nuevo.' }, limit.headers)
    }

    const downloadUrl = await createSignedKitUrl(KIT_FREE_OBJECT, 15 * 60, KIT_FREE_FILENAME)
    const emailUrl = await createSignedKitUrl(KIT_FREE_OBJECT, 604800, KIT_FREE_FILENAME)
    const email = await sendFreeTemplateEmail({ to: parsed.email, downloadUrl: emailUrl })

    return json(
      200,
      { ok: true, downloadUrl, emailSent: email.sent },
      limit.headers,
    )
  } catch (err) {
    console.error('[kit/lead] failed:', err instanceof Error ? err.message : 'unknown')
    return json(500, { error: 'No pudimos enviar la plantilla. Inténtalo de nuevo.' }, limit.headers)
  }
}
