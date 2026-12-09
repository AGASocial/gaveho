import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MetaApiError, refreshLongLivedToken } from './instagram'

test('instagram parse forwards error_subcode to MetaApiError', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({ error: { message: 'Denied', code: 200, error_subcode: 458 } }),
      { status: 400, headers: { 'content-type': 'application/json' } },
    )
  try {
    await refreshLongLivedToken('tok')
    assert.fail('expected MetaApiError')
  } catch (err) {
    assert.ok(err instanceof MetaApiError)
    assert.equal(err.code, 200)
    assert.equal(err.subcode, 458)
  } finally {
    globalThis.fetch = original
  }
})
