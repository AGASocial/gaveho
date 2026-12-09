import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  chicagoDateKey,
  compareNullableNumber,
  formatChicago,
  isRendimientoPostId,
} from './rendimiento-shared'

test('chicagoDateKey returns YYYY-MM-DD in America/Chicago', () => {
  // 2026-01-15T06:00:00Z is still 2026-01-15 in Chicago (CST, UTC-6)
  assert.equal(chicagoDateKey('2026-01-15T06:00:00.000Z'), '2026-01-15')
  // Just after midnight UTC on Jan 16 is still Jan 15 in Chicago
  assert.equal(chicagoDateKey('2026-01-16T05:30:00.000Z'), '2026-01-15')
  assert.equal(chicagoDateKey(null), null)
})

test('compareNullableNumber: nulls always last in both directions', () => {
  assert.equal(compareNullableNumber(null, 0, 1) > 0, true)
  assert.equal(compareNullableNumber(null, 0, -1) > 0, true)
  assert.equal(compareNullableNumber(0, null, 1) < 0, true)
  assert.equal(compareNullableNumber(0, null, -1) < 0, true)
  assert.equal(compareNullableNumber(1, 2, 1) < 0, true)
  assert.equal(compareNullableNumber(1, 2, -1) > 0, true)
  assert.equal(compareNullableNumber(null, null, 1), 0)
})

test('formatChicago does not throw on invalid input', () => {
  assert.equal(formatChicago(null), '—')
  assert.ok(typeof formatChicago('2026-01-15T18:00:00.000Z') === 'string')
})

test('isRendimientoPostId accepts UUID v4-ish and rejects junk', () => {
  assert.equal(isRendimientoPostId('550e8400-e29b-41d4-a716-446655440000'), true)
  assert.equal(isRendimientoPostId('not-a-uuid'), false)
  assert.equal(isRendimientoPostId(''), false)
})
