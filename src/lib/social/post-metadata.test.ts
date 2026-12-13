import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  METADATA_LIST_STRING_MAX,
  METADATA_MAX_BYTES,
  METADATA_MAX_DEPTH,
  normalizeMetadataForDisplay,
  parseOptionalCreateMetadata,
  truncateMetadataForList,
  validateMetadata,
} from './post-metadata'

test('validateMetadata rejects non-objects (array, string, null)', () => {
  assert.equal(validateMetadata(null).ok, false)
  assert.equal(validateMetadata('x').ok, false)
  assert.equal(validateMetadata([]).ok, false)
  assert.equal(validateMetadata(1).ok, false)
  const arr = validateMetadata([{ a: 1 }])
  assert.equal(arr.ok, false)
  if (!arr.ok) assert.match(arr.error, /object/)
})

test('validateMetadata accepts plain object and returns sanitized value', () => {
  const r = validateMetadata({ topic: 'hola', tags: ['a'] })
  assert.equal(r.ok, true)
  if (r.ok) {
    assert.equal(r.value.topic, 'hola')
    assert.deepEqual(r.value.tags, ['a'])
  }
})

test('validateMetadata enforces 32 KiB UTF-8 boundary', () => {
  // Use a custom key so the recommended-field 20k string soft rule does not fire first.
  const make = (bytes: number) => {
    const overhead = '{"blob":""}'.length
    return { blob: 'a'.repeat(Math.max(0, bytes - overhead)) }
  }
  const under = validateMetadata(make(METADATA_MAX_BYTES))
  assert.equal(under.ok, true)

  const over = validateMetadata(make(METADATA_MAX_BYTES + 1))
  assert.equal(over.ok, false)
  if (!over.ok) assert.match(over.error, /32|bytes/i)
})

test('validateMetadata rejects depth beyond max', () => {
  let nest: unknown = { leaf: true }
  for (let i = 0; i < METADATA_MAX_DEPTH + 2; i++) nest = { n: nest }
  const r = validateMetadata(nest)
  assert.equal(r.ok, false)
  if (!r.ok) assert.match(r.error, /depth/)
})

test('validateMetadata rejects prototype-pollution keys at any depth', () => {
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const top = validateMetadata({ [key]: {} })
    assert.equal(top.ok, false)
    if (!top.ok) assert.match(top.error, new RegExp(key))

    const nested = validateMetadata({ a: { b: { [key]: 1 } } })
    assert.equal(nested.ok, false)
  }
})

test('validateMetadata soft rules: tags, duration_sec, long strings', () => {
  const badTags = validateMetadata({ tags: 'nope' })
  assert.equal(badTags.ok, false)
  if (!badTags.ok) assert.match(badTags.error, /tags/)

  const badTagsItems = validateMetadata({ tags: [1, 2] })
  assert.equal(badTagsItems.ok, false)

  const badDur = validateMetadata({ duration_sec: -1 })
  assert.equal(badDur.ok, false)
  if (!badDur.ok) assert.match(badDur.error, /duration_sec/)

  const nan = validateMetadata({ duration_sec: Number.NaN })
  assert.equal(nan.ok, false)

  const long = validateMetadata({ notes: 'z'.repeat(20_001) })
  assert.equal(long.ok, false)
  if (!long.ok) assert.match(long.error, /notes/)

  const ok = validateMetadata({ duration_sec: 0, tags: [], topic: 'ok' })
  assert.equal(ok.ok, true)
})

test('parseOptionalCreateMetadata: missing/null = absent; object validated', () => {
  assert.deepEqual(parseOptionalCreateMetadata({}), { ok: true, metadata: undefined })
  assert.deepEqual(parseOptionalCreateMetadata({ metadata: null }), { ok: true, metadata: undefined })
  const bad = parseOptionalCreateMetadata({ metadata: [] })
  assert.equal(bad.ok, false)
  const good = parseOptionalCreateMetadata({ metadata: { producer: 'claude' } })
  assert.equal(good.ok, true)
  if (good.ok) assert.equal(good.metadata?.producer, 'claude')
})

test('normalizeMetadataForDisplay ignores wrongly typed recommended fields', () => {
  assert.equal(normalizeMetadataForDisplay(null), null)
  assert.equal(normalizeMetadataForDisplay([]), null)
  const n = normalizeMetadataForDisplay({
    topic: 'ok',
    tags: 'bad',
    duration_sec: 'no',
    producer: 12,
    style: 'clay-3d',
    custom: { nested: true },
  })
  assert.ok(n)
  assert.equal(n!.topic, 'ok')
  assert.equal(n!.style, 'clay-3d')
  assert.equal('tags' in n!, false)
  assert.equal('duration_sec' in n!, false)
  assert.equal('producer' in n!, false)
  assert.deepEqual(n!.custom, { nested: true })
})

test('truncateMetadataForList shortens heavy strings and sets metadata_truncated', () => {
  const short = truncateMetadataForList({ producer: 'claude', topic: 'hi' })
  assert.equal(short.metadata_truncated, false)
  assert.equal(short.metadata?.producer, 'claude')

  const longScript = 's'.repeat(METADATA_LIST_STRING_MAX + 50)
  const long = truncateMetadataForList({ script: longScript, notes: 'n'.repeat(10), hook: 'h'.repeat(METADATA_LIST_STRING_MAX + 1) })
  assert.equal(long.metadata_truncated, true)
  assert.ok(typeof long.metadata?.script === 'string')
  assert.ok((long.metadata!.script as string).length <= METADATA_LIST_STRING_MAX + 1) // + ellipsis
  assert.ok((long.metadata!.script as string).endsWith('…'))
  assert.equal(long.metadata?.notes, 'n'.repeat(10))
  assert.ok((long.metadata!.hook as string).endsWith('…'))

  assert.deepEqual(truncateMetadataForList(null), { metadata: null, metadata_truncated: false })
})

test('validateMetadata on patch blocks pollution keys so merge cannot introduce them', () => {
  // Agent PATCH merge/replace always runs validateMetadata on the patch (allowTopLevelNulls).
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const r = validateMetadata({ topic: 'ok', [key]: { x: 1 } }, { allowTopLevelNulls: true })
    assert.equal(r.ok, false)
  }
  // Computed key — a literal `__proto__:` would set the prototype, not an own property.
  const deep = validateMetadata({ a: { b: { ['__proto__']: 1 } } }, { allowTopLevelNulls: true })
  assert.equal(deep.ok, false)
  // Nested depth beyond max is also rejected on the patch (cannot sneak in via merge).
  let nest: unknown = { leaf: 1 }
  for (let i = 0; i < METADATA_MAX_DEPTH + 2; i++) nest = { n: nest }
  assert.equal(validateMetadata(nest, { allowTopLevelNulls: true }).ok, false)
})
