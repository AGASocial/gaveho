import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  GENERATION_CONTEXT_MAX_BYTES,
  normalizeProducerSlug,
  parseExplicitProducer,
  parsePatchGenerationContext,
  parsePatchProducer,
  resolveCreateProducerContext,
  truncateGenerationContextForList,
  validateGenerationContext,
} from './producer-context'

test('parseExplicitProducer trims, lowercases, and rejects invalid slugs', () => {
  const ok = parseExplicitProducer('  Claude-Reels  ')
  assert.equal(ok.ok, true)
  if (ok.ok) assert.equal(ok.value, 'claude-reels')

  const spaced = parseExplicitProducer('Claude Reels')
  assert.equal(spaced.ok, false)

  const bad = parseExplicitProducer('***')
  assert.equal(bad.ok, false)
})

test('normalizeProducerSlug turns spaces into hyphens and skips values that cannot normalize', () => {
  assert.equal(normalizeProducerSlug('Claude Reels'), 'claude-reels')
  assert.equal(normalizeProducerSlug('claude-reels'), 'claude-reels')
  assert.equal(normalizeProducerSlug('***'), null)
  assert.equal(normalizeProducerSlug(''), null)
})

test('resolveCreateProducerContext: explicit producer wins; metadata.producer fallback; never uses key name', () => {
  const explicit = resolveCreateProducerContext(
    { producer: 'Cadenza-Videos' },
    { producer: 'gaveho' },
  )
  assert.equal(explicit.ok, true)
  if (explicit.ok) {
    assert.equal(explicit.value.producer, 'cadenza-videos')
    assert.equal(explicit.value.requested, true)
  }

  const fallback = resolveCreateProducerContext({}, { producer: 'Claude Reels' })
  assert.equal(fallback.ok, true)
  if (fallback.ok) {
    assert.equal(fallback.value.producer, 'claude-reels')
    assert.equal(fallback.value.requested, false)
  }

  const none = resolveCreateProducerContext({}, undefined)
  assert.equal(none.ok, true)
  if (none.ok) {
    assert.equal(none.value.producer, null)
    assert.equal(none.value.generationContext, null)
  }

  // Key name is not an input — producer stays null when the body/metadata omit it.
  const notFromKey = resolveCreateProducerContext({ caption: 'x' }, { topic: 't' })
  assert.equal(notFromKey.ok, true)
  if (notFromKey.ok) assert.equal(notFromKey.value.producer, null)
})

test('resolveCreateProducerContext: generation_context, prompts alias, metadata fallbacks, array wrap', () => {
  const top = resolveCreateProducerContext(
    { generation_context: { hook_text: 'hola', duration_sec: 12 } },
    undefined,
  )
  assert.equal(top.ok, true)
  if (top.ok) assert.equal(top.value.generationContext?.hook_text, 'hola')

  const alias = resolveCreateProducerContext({ prompts: { visual_style: 'toon' } }, undefined)
  assert.equal(alias.ok, true)
  if (alias.ok) assert.equal(alias.value.generationContext?.visual_style, 'toon')

  const wrapped = resolveCreateProducerContext({ prompts: ['a cat', 'a dog'] }, undefined)
  assert.equal(wrapped.ok, true)
  if (wrapped.ok) assert.deepEqual(wrapped.value.generationContext?.image_prompts, ['a cat', 'a dog'])

  const meta = resolveCreateProducerContext({}, { generation_context: { model: 'studio-v1' } })
  assert.equal(meta.ok, true)
  if (meta.ok) assert.equal(meta.value.generationContext?.model, 'studio-v1')

  const metaPrompts = resolveCreateProducerContext({}, { prompts: ['scene'] })
  assert.equal(metaPrompts.ok, true)
  if (metaPrompts.ok) assert.deepEqual(metaPrompts.value.generationContext?.image_prompts, ['scene'])
})

test('invalid producer and oversized generation_context return errors (422 path)', () => {
  const producer = resolveCreateProducerContext({ producer: 'NOPE!!' }, undefined)
  assert.equal(producer.ok, false)

  const overhead = '{"blob":""}'.length
  const over = validateGenerationContext({ blob: 'a'.repeat(GENERATION_CONTEXT_MAX_BYTES + 1 - overhead) })
  assert.equal(over.ok, false)
  if (!over.ok) assert.match(over.error, /100|bytes/i)

  const resolved = resolveCreateProducerContext(
    { generation_context: { blob: 'a'.repeat(GENERATION_CONTEXT_MAX_BYTES) } },
    undefined,
  )
  assert.equal(resolved.ok, false)
})

test('validateGenerationContext rejects pollution keys and soft type errors', () => {
  const pollution = validateGenerationContext({ constructor: {} })
  assert.equal(pollution.ok, false)

  const badVoice = validateGenerationContext({ voice: 3 })
  assert.equal(badVoice.ok, false)

  const badPrompts = validateGenerationContext({ image_prompts: [1] })
  assert.equal(badPrompts.ok, false)

  const okVoice = validateGenerationContext({
    voice: { provider: 'elevenlabs', voice_id: 'daniel', speed: 1 },
  })
  assert.equal(okVoice.ok, true)
})

test('PATCH producer / generation_context parse: set, clear, prompts alias', () => {
  const set = parsePatchProducer({ producer: 'gaveho' })
  assert.equal(set.ok, true)
  if (set.ok) assert.deepEqual(set.op, { kind: 'set', value: 'gaveho' })

  const clear = parsePatchProducer({ producer: null })
  assert.equal(clear.ok, true)
  if (clear.ok) assert.equal(clear.op.kind, 'clear')

  const ctx = parsePatchGenerationContext({ generation_context: { hook_text: 'x' } })
  assert.equal(ctx.ok, true)
  if (ctx.ok && ctx.op.kind === 'set') assert.equal(ctx.op.value.hook_text, 'x')

  const alias = parsePatchGenerationContext({ prompts: ['img'] })
  assert.equal(alias.ok, true)
  if (alias.ok && alias.op.kind === 'set') assert.deepEqual(alias.op.value.image_prompts, ['img'])

  const cleared = parsePatchGenerationContext({ generation_context: null })
  assert.equal(cleared.ok, true)
  if (cleared.ok) assert.equal(cleared.op.kind, 'clear')
})

test('truncateGenerationContextForList shortens long strings', () => {
  const long = 'z'.repeat(600)
  const { generation_context, generation_context_truncated } = truncateGenerationContextForList({
    script: long,
    image_prompts: [long],
  })
  assert.equal(generation_context_truncated, true)
  assert.ok(typeof generation_context?.script === 'string' && generation_context.script.endsWith('…'))
})
