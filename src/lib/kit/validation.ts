const EMAIL_MAX = 254
/** Practical RFC 5322 subset; input is already trimmed and lowercased. */
const EMAIL_RE =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

const TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/
const SESSION_ID_RE = /^cs_(test|live)_[A-Za-z0-9]+$/
const SOURCE_RE = /^[a-z0-9_-]{1,64}$/

export type ParsedEmail = { ok: true; email: string } | { ok: false; error: string }

export function parseEmail(value: unknown): ParsedEmail {
  if (typeof value !== 'string') return { ok: false, error: 'El correo no es válido.' }
  const email = value.trim().toLowerCase()
  if (!email || email.length > EMAIL_MAX || !EMAIL_RE.test(email)) {
    return { ok: false, error: 'El correo no es válido.' }
  }
  return { ok: true, email }
}

export function isValidDownloadToken(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_RE.test(value)
}

export function isValidCheckoutSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID_RE.test(value)
}

export function parseLeadSource(value: unknown): string {
  if (typeof value !== 'string') return 'kit_landing'
  const source = value.trim().toLowerCase()
  return SOURCE_RE.test(source) ? source : 'kit_landing'
}
