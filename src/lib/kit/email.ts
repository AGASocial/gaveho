import { Resend } from 'resend'

export type KitEmailResult = { sent: true } | { sent: false; reason: string }

const DEFAULT_FROM = 'GAVEHO <hola@notification.aga.social>'

function kitEmailFrom(): string {
  return process.env.KIT_EMAIL_FROM?.trim() || DEFAULT_FROM
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

async function sendKitEmail(opts: {
  to: string
  subject: string
  html: string
  text: string
}): Promise<KitEmailResult> {
  const apiKey = process.env.RESEND_API_KEY?.trim()
  if (!apiKey) {
    return { sent: false, reason: 'RESEND_API_KEY is not configured.' }
  }

  try {
    const resend = new Resend(apiKey)
    const { error } = await resend.emails.send({
      from: kitEmailFrom(),
      to: opts.to,
      subject: opts.subject,
      html: opts.html,
      text: opts.text,
    })
    if (error) {
      console.error('[kit/email] Resend rejected the message:', error.name)
      return { sent: false, reason: 'Resend returned an error.' }
    }
    return { sent: true }
  } catch (err) {
    console.error('[kit/email] send failed:', err instanceof Error ? err.message : 'unknown error')
    return { sent: false, reason: 'Could not send email.' }
  }
}

function wrapHtml(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="es">
  <body style="margin:0;padding:24px;background:#0b0f0c;color:#e5e7eb;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">
    <div style="max-width:560px;margin:0 auto;border:2px solid #059669;padding:24px;background:#050805;">
      <p style="margin:0 0 16px;color:#34d399;font-size:13px;">▸ ${escapeHtml(title)}</p>
      ${body}
      <p style="margin:24px 0 0;color:#6b7280;font-size:12px;">GAVEHO · gaveho.com</p>
    </div>
  </body>
</html>`
}

export function freeTemplateEmailContent(downloadUrl: string): { subject: string; html: string; text: string } {
  const safeUrl = escapeHtml(downloadUrl)
  const subject = 'Tu plantilla gratis: resumen diario con Grok Bot'
  const text = [
    'Hola,',
    '',
    'Aquí tienes la plantilla gratis para montar tu primer agente de resumen diario con Grok Bot.',
    '',
    `Descarga (válida 7 días): ${downloadUrl}`,
    '',
    'Si no pediste esta plantilla, puedes ignorar este correo.',
    '',
    'Gabriel · GAVEHO',
  ].join('\n')
  const html = wrapHtml(
    'plantilla gratis',
    `<p style="margin:0 0 12px;line-height:1.5;">Aquí tienes la plantilla gratis para montar tu primer agente de resumen diario con Grok Bot.</p>
     <p style="margin:0 0 16px;"><a href="${safeUrl}" style="display:inline-block;padding:10px 16px;background:#047857;color:#fff;text-decoration:none;font-weight:700;">Descargar la plantilla</a></p>
     <p style="margin:0;color:#9ca3af;font-size:13px;line-height:1.5;">El enlace caduca en 7 días. Si no pediste esta plantilla, puedes ignorar este correo.</p>`,
  )
  return { subject, html, text }
}

export function kitOrderEmailContent(accessUrl: string): { subject: string; html: string; text: string } {
  const safeUrl = escapeHtml(accessUrl)
  const subject = 'Tu acceso al Kit de Agentes con Grok Bot'
  const text = [
    'Hola,',
    '',
    'Gracias por tu compra. Tu Kit de Agentes con Grok Bot ya está listo.',
    '',
    `Abre tu página de acceso: ${accessUrl}`,
    '',
    'Desde ahí puedes descargar el ZIP (guía + 3 plantillas) y, cuando estén listos, ver los 4 videos.',
    '',
    'Si tienes un problema con el acceso, escríbeme a hola@notification.aga.social.',
    '',
    'Gabriel · GAVEHO',
  ].join('\n')
  const html = wrapHtml(
    'kit de agentes',
    `<p style="margin:0 0 12px;line-height:1.5;">Gracias por tu compra. Tu <strong>Kit de Agentes con Grok Bot</strong> ya está listo.</p>
     <p style="margin:0 0 16px;"><a href="${safeUrl}" style="display:inline-block;padding:10px 16px;background:#047857;color:#fff;text-decoration:none;font-weight:700;">Abrir mi acceso</a></p>
     <p style="margin:0;color:#9ca3af;font-size:13px;line-height:1.5;">Guarda este enlace. Si tienes un problema con el acceso, escribe a hola@notification.aga.social.</p>`,
  )
  return { subject, html, text }
}

export async function sendFreeTemplateEmail(opts: { to: string; downloadUrl: string }): Promise<KitEmailResult> {
  const content = freeTemplateEmailContent(opts.downloadUrl)
  return sendKitEmail({ to: opts.to, ...content })
}

export async function sendKitOrderEmail(opts: { to: string; accessUrl: string }): Promise<KitEmailResult> {
  const content = kitOrderEmailContent(opts.accessUrl)
  return sendKitEmail({ to: opts.to, ...content })
}
