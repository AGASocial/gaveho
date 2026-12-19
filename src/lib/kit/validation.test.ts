import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  isValidCheckoutSessionId,
  isValidDownloadToken,
  parseEmail,
  parseLeadSource,
} from './validation'
import { generateDownloadToken } from './orders'

test('parseEmail trims, lowercases, and accepts a normal address', () => {
  const parsed = parseEmail('  Hola@Example.COM ')
  assert.equal(parsed.ok, true)
  if (parsed.ok) assert.equal(parsed.email, 'hola@example.com')
})

test('parseEmail rejects empty, oversized, and malformed values', () => {
  assert.equal(parseEmail('').ok, false)
  assert.equal(parseEmail('not-an-email').ok, false)
  assert.equal(parseEmail('a@b').ok, false)
  assert.equal(parseEmail(`${'a'.repeat(250)}@x.co`).ok, false)
  assert.equal(parseEmail(null).ok, false)
})

test('download token format is strict', () => {
  assert.equal(isValidDownloadToken('abc'), false)
  assert.equal(isValidDownloadToken('a'.repeat(31)), false)
  assert.equal(isValidDownloadToken('a'.repeat(32)), true)
  assert.equal(isValidDownloadToken(`${'A1_-'.repeat(8)}`), true)
  assert.equal(isValidDownloadToken('bad token with spaces!!!!'), false)
  assert.equal(isValidDownloadToken('plus+slash/not-allowed-here-xxxx'), false)
})

test('checkout session id format is strict', () => {
  assert.equal(isValidCheckoutSessionId('cs_test_abc123'), true)
  assert.equal(isValidCheckoutSessionId('cs_live_XYZ789'), true)
  assert.equal(isValidCheckoutSessionId('cs_abc123'), false)
  assert.equal(isValidCheckoutSessionId('pi_test_abc'), false)
  assert.equal(isValidCheckoutSessionId('cs_test_abc-123'), false)
})

test('parseLeadSource falls back to kit_landing', () => {
  assert.equal(parseLeadSource('kit_landing'), 'kit_landing')
  assert.equal(parseLeadSource('Home Page'), 'kit_landing')
  assert.equal(parseLeadSource(undefined), 'kit_landing')
})

test('generateDownloadToken is high entropy and URL-safe', () => {
  const tokens = new Set<string>()
  for (let i = 0; i < 40; i++) {
    const token = generateDownloadToken()
    assert.equal(isValidDownloadToken(token), true)
    assert.ok(token.length >= 43)
    assert.match(token, /^[A-Za-z0-9_-]+$/)
    const bytes = Buffer.from(token, 'base64url')
    assert.equal(bytes.length, 32)
    tokens.add(token)
  }
  assert.equal(tokens.size, 40)
})
