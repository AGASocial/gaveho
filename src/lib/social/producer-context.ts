/**
 * Agent producer slug + generation/prompt context: hard validation for API writes,
 * fallbacks from metadata / `prompts`, and list truncation.
 *
 * Hard rules (422): producer slug `^[a-z0-9][a-z0-9._-]{0,63}$`; generation_context
 * a plain JSON object; ≤100 KiB UTF-8; depth ≤8; key-count sanity; no prototype-pollution
 * keys; JSON-serializable values only. Documented fields are soft-checked when present.
 */

import { PROTOTYPE_POLLUTION_KEYS } from './post-metadata'

export const PRODUCER_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const GENERATION_CONTEXT_MAX_BYTES = 100 * 1024
export const GENERATION_CONTEXT_MAX_DEPTH = 8
export const GENERATION_CONTEXT_MAX_KEYS = 400
export const GENERATION_CONTEXT_STRING_MAX = 40_000
export const GENERATION_CONTEXT_LIST_STRING_MAX = 500

export const PRODUCER_CONTEXT_STORAGE_UNAVAILABLE = 'producer context storage not available'
export const GENERATION_CONTEXT_SIZE_LIMIT_MESSAGE = `generation_context must be ≤ ${GENERATION_CONTEXT_MAX_BYTES} bytes (UTF-8 JSON).`

export type ProducerContextError = { ok: false; error: string }
export type GenerationContext = Record<string, unknown>

const DOCUMENTED_STRING_FIELDS = [
  'script',
  'script_prompt',
  'visual_style',
  'music_style',
  'sfx',
  'model',
  'hook_text',
  'cta_text',
  'subtitle_style',
  'notes',
] as const

function utf8ByteLength(s: string): number {
  return new TextEncoder().encode(s).length
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/** Trim + lowercase. Does not rewrite spaces (top-level producer must already be a slug). */
export function lowercaseProducer(raw: string): string {
  return raw.trim().toLowerCase()
}

/**
 * Normalize a free-form producer label to a slug: trim, lowercase, spaces → '-'.
 * Returns null when the result cannot match the slug rules.
 */
export function normalizeProducerSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const slug = raw.trim().toLowerCase().replace(/\s+/g, '-')
  if (!slug || !PRODUCER_SLUG_RE.test(slug)) return null
  return slug
}

export function isValidProducerSlug(value: string): boolean {
  return PRODUCER_SLUG_RE.test(value)
}

export function parseExplicitProducer(
  raw: unknown,
): { ok: true; value: string } | ProducerContextError {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'producer must be a string.' }
  }
  const slug = lowercaseProducer(raw)
  if (!slug || !PRODUCER_SLUG_RE.test(slug)) {
    return {
      ok: false,
      error: 'producer must be a lowercase slug (a-z, 0-9, ., _, -), 1–64 chars, starting with a letter or digit.',
    }
  }
  return { ok: true, value: slug }
}

function walkHardRules(
  value: unknown,
  depth: number,
  counts: { keys: number },
): string | null {
  if (depth > GENERATION_CONTEXT_MAX_DEPTH) {
    return `generation_context nesting depth must be ≤ ${GENERATION_CONTEXT_MAX_DEPTH}.`
  }
  if (value === null) return null
  const t = typeof value
  if (t === 'string' || t === 'number' || t === 'boolean') {
    if (t === 'number' && !Number.isFinite(value as number)) {
      return 'generation_context must not contain non-finite numbers (NaN/Infinity).'
    }
    return null
  }
  if (t !== 'object') {
    return 'generation_context must only contain JSON values (objects, arrays, strings, numbers, booleans, null).'
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const err = walkHardRules(item, depth + 1, counts)
      if (err) return err
    }
    return null
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(k)) {
      return `generation_context must not include reserved key "${k}".`
    }
    counts.keys += 1
    if (counts.keys > GENERATION_CONTEXT_MAX_KEYS) {
      return `generation_context has too many keys (max ${GENERATION_CONTEXT_MAX_KEYS}).`
    }
    const err = walkHardRules(v, depth + 1, counts)
    if (err) return err
  }
  return null
}

function validateVoice(v: unknown): string | null {
  if (typeof v === 'string') {
    if (v.length > GENERATION_CONTEXT_STRING_MAX) {
      return `generation_context.voice must be ≤ ${GENERATION_CONTEXT_STRING_MAX} characters.`
    }
    return null
  }
  if (!isPlainObject(v)) {
    return 'generation_context.voice must be a string or object when present.'
  }
  for (const field of ['provider', 'voice_id', 'voice_name', 'model'] as const) {
    if (!(field in v) || v[field] === undefined || v[field] === null) continue
    if (typeof v[field] !== 'string') {
      return `generation_context.voice.${field} must be a string when present.`
    }
  }
  if ('speed' in v && v.speed !== undefined && v.speed !== null) {
    if (typeof v.speed !== 'number' || !Number.isFinite(v.speed)) {
      return 'generation_context.voice.speed must be a finite number when present.'
    }
  }
  return null
}

function validateDocumentedSoft(obj: Record<string, unknown>): string | null {
  for (const field of DOCUMENTED_STRING_FIELDS) {
    if (!(field in obj) || obj[field] === undefined || obj[field] === null) continue
    const v = obj[field]
    if (field === 'sfx') {
      if (typeof v === 'string') {
        if (v.length > GENERATION_CONTEXT_STRING_MAX) {
          return `generation_context.sfx must be ≤ ${GENERATION_CONTEXT_STRING_MAX} characters.`
        }
        continue
      }
      if (Array.isArray(v) && v.every((item) => typeof item === 'string')) continue
      return 'generation_context.sfx must be a string or array of strings when present.'
    }
    if (typeof v !== 'string') {
      return `generation_context.${field} must be a string when present.`
    }
    if (v.length > GENERATION_CONTEXT_STRING_MAX) {
      return `generation_context.${field} must be ≤ ${GENERATION_CONTEXT_STRING_MAX} characters.`
    }
  }

  if ('image_prompts' in obj && obj.image_prompts !== undefined && obj.image_prompts !== null) {
    if (!Array.isArray(obj.image_prompts) || obj.image_prompts.some((t) => typeof t !== 'string')) {
      return 'generation_context.image_prompts must be an array of strings when present.'
    }
  }

  if ('voice' in obj && obj.voice !== undefined && obj.voice !== null) {
    const err = validateVoice(obj.voice)
    if (err) return err
  }

  for (const field of ['duration_sec', 'scene_count', 'words_per_sec'] as const) {
    if (!(field in obj) || obj[field] === undefined || obj[field] === null) continue
    const n = obj[field]
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) {
      return `generation_context.${field} must be a finite number ≥ 0 when present.`
    }
  }

  return null
}

export function validateGenerationContext(
  raw: unknown,
): { ok: true; value: GenerationContext } | ProducerContextError {
  if (raw === null || raw === undefined) {
    return { ok: false, error: 'generation_context must be a JSON object.' }
  }
  if (Array.isArray(raw)) {
    return { ok: false, error: 'generation_context must be a JSON object, not an array.' }
  }
  if (typeof raw !== 'object') {
    return { ok: false, error: 'generation_context must be a JSON object.' }
  }

  let serialized: string
  try {
    serialized = JSON.stringify(raw)
  } catch {
    return { ok: false, error: 'generation_context must be JSON-serializable.' }
  }
  if (serialized === undefined) {
    return { ok: false, error: 'generation_context must be a JSON object.' }
  }
  if (utf8ByteLength(serialized) > GENERATION_CONTEXT_MAX_BYTES) {
    return { ok: false, error: GENERATION_CONTEXT_SIZE_LIMIT_MESSAGE }
  }

  const counts = { keys: 0 }
  const hard = walkHardRules(raw, 1, counts)
  if (hard) return { ok: false, error: hard }

  const obj = raw as Record<string, unknown>
  const soft = validateDocumentedSoft(obj)
  if (soft) return { ok: false, error: soft }

  const value = JSON.parse(serialized) as Record<string, unknown>
  for (const k of Object.keys(value)) {
    if (value[k] === null) delete value[k]
  }
  return { ok: true, value }
}

function wrapPromptsArray(raw: unknown): GenerationContext | null {
  if (!Array.isArray(raw)) return null
  if (raw.some((item) => typeof item !== 'string')) return null
  return { image_prompts: raw as string[] }
}

function parsePromptsValue(
  raw: unknown,
  label: string,
): { ok: true; value: GenerationContext } | ProducerContextError {
  const wrapped = wrapPromptsArray(raw)
  if (wrapped) return validateGenerationContext(wrapped)
  if (Array.isArray(raw)) {
    return { ok: false, error: `${label} must be an object or an array of strings.` }
  }
  const validated = validateGenerationContext(raw)
  if (!validated.ok) {
    return { ok: false, error: validated.error.replaceAll('generation_context', label) }
  }
  return validated
}

export type ResolvedCreateProducerContext = {
  producer: string | null
  generationContext: GenerationContext | null
  /** True when the caller sent producer / generation_context / prompts (top-level or metadata fallbacks). */
  requested: boolean
}

/**
 * Resolve producer + generation_context for POST.
 * Producer is never derived from the agent key name.
 */
export function resolveCreateProducerContext(
  body: Record<string, unknown>,
  metadata: Record<string, unknown> | undefined,
): { ok: true; value: ResolvedCreateProducerContext } | ProducerContextError {
  let producer: string | null = null
  const producerRequested = 'producer' in body && body.producer !== undefined && body.producer !== null

  if (producerRequested) {
    const parsed = parseExplicitProducer(body.producer)
    if (!parsed.ok) return parsed
    producer = parsed.value
  } else if (metadata && typeof metadata.producer === 'string' && metadata.producer.trim()) {
    producer = normalizeProducerSlug(metadata.producer)
  }

  const hasTopContext = 'generation_context' in body && body.generation_context !== undefined && body.generation_context !== null
  const hasTopPrompts = 'prompts' in body && body.prompts !== undefined && body.prompts !== null
  const metaContext = metadata?.generation_context
  const metaPrompts = metadata?.prompts
  const hasMetaContext = isPlainObject(metaContext)
  const hasMetaPrompts = metaPrompts !== undefined && metaPrompts !== null

  let generationContext: GenerationContext | null = null
  const contextRequested = hasTopContext || hasTopPrompts

  if (hasTopContext) {
    const parsed = validateGenerationContext(body.generation_context)
    if (!parsed.ok) return parsed
    generationContext = parsed.value
  } else if (hasTopPrompts) {
    const parsed = parsePromptsValue(body.prompts, 'prompts')
    if (!parsed.ok) return parsed
    generationContext = parsed.value
  } else if (hasMetaContext) {
    const parsed = validateGenerationContext(metaContext)
    if (!parsed.ok) {
      return { ok: false, error: parsed.error.replaceAll('generation_context', 'metadata.generation_context') }
    }
    generationContext = parsed.value
  } else if (hasMetaPrompts) {
    const parsed = parsePromptsValue(metaPrompts, 'metadata.prompts')
    if (!parsed.ok) return parsed
    generationContext = parsed.value
  }

  return {
    ok: true,
    value: {
      producer,
      generationContext,
      requested: producerRequested || contextRequested,
    },
  }
}

export type PatchProducerOp =
  | { kind: 'absent' }
  | { kind: 'clear' }
  | { kind: 'set'; value: string }

export type PatchGenerationContextOp =
  | { kind: 'absent' }
  | { kind: 'clear' }
  | { kind: 'set'; value: GenerationContext }

export function parsePatchProducer(
  body: Record<string, unknown>,
): { ok: true; op: PatchProducerOp } | ProducerContextError {
  if (!('producer' in body) || body.producer === undefined) {
    return { ok: true, op: { kind: 'absent' } }
  }
  if (body.producer === null) return { ok: true, op: { kind: 'clear' } }
  const parsed = parseExplicitProducer(body.producer)
  if (!parsed.ok) return parsed
  return { ok: true, op: { kind: 'set', value: parsed.value } }
}

export function parsePatchGenerationContext(
  body: Record<string, unknown>,
): { ok: true; op: PatchGenerationContextOp } | ProducerContextError {
  const hasContext = 'generation_context' in body
  const hasPrompts = 'prompts' in body
  if (!hasContext && !hasPrompts) return { ok: true, op: { kind: 'absent' } }

  if (hasContext) {
    if (body.generation_context === undefined) return { ok: true, op: { kind: 'absent' } }
    if (body.generation_context === null) return { ok: true, op: { kind: 'clear' } }
    const parsed = validateGenerationContext(body.generation_context)
    if (!parsed.ok) return parsed
    return { ok: true, op: { kind: 'set', value: parsed.value } }
  }

  if (body.prompts === undefined) return { ok: true, op: { kind: 'absent' } }
  if (body.prompts === null) return { ok: true, op: { kind: 'clear' } }
  const parsed = parsePromptsValue(body.prompts, 'prompts')
  if (!parsed.ok) return parsed
  return { ok: true, op: { kind: 'set', value: parsed.value } }
}

/** Effective producer: column, else normalized metadata.producer. */
export function effectiveProducer(
  column: unknown,
  metadata: Record<string, unknown> | null | undefined,
): string | null {
  if (typeof column === 'string' && column.trim()) return column.trim()
  return normalizeProducerSlug(metadata?.producer)
}

export function isProducerContextStorageUnavailableError(
  error: { code?: string; message?: string } | null | undefined,
): boolean {
  if (!error) return false
  if (error.code === '42703' || error.code === 'PGRST204') return true
  const msg = (error.message ?? '').toLowerCase()
  return (
    (msg.includes('column') && msg.includes('does not exist')) ||
    (msg.includes('could not find') && msg.includes('column') && msg.includes('schema cache'))
  )
}

export function isProducerContextConstraintViolationError(
  error: { code?: string; message?: string } | null | undefined,
): boolean {
  if (!error) return false
  if (error.code === '23514') return true
  const msg = (error.message ?? '').toLowerCase()
  return (
    msg.includes('gaveho_social_posts_producer_slug_check') ||
    msg.includes('gaveho_social_posts_generation_context_object_check')
  )
}

function truncateJsonStrings(value: unknown, maxString: number): { value: unknown; truncated: boolean } {
  if (typeof value === 'string') {
    if (value.length > maxString) return { value: `${value.slice(0, maxString)}…`, truncated: true }
    return { value, truncated: false }
  }
  if (Array.isArray(value)) {
    let truncated = false
    const out = value.map((item) => {
      const next = truncateJsonStrings(item, maxString)
      if (next.truncated) truncated = true
      return next.value
    })
    return { value: out, truncated }
  }
  if (isPlainObject(value)) {
    let truncated = false
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      const next = truncateJsonStrings(v, maxString)
      if (next.truncated) truncated = true
      out[k] = next.value
    }
    return { value: out, truncated }
  }
  return { value, truncated: false }
}

export function truncateGenerationContextForList(
  raw: unknown,
  maxString = GENERATION_CONTEXT_LIST_STRING_MAX,
): { generation_context: GenerationContext | null; generation_context_truncated: boolean } {
  if (!isPlainObject(raw)) return { generation_context: null, generation_context_truncated: false }
  let copy: Record<string, unknown>
  try {
    copy = JSON.parse(JSON.stringify(raw)) as Record<string, unknown>
  } catch {
    return { generation_context: null, generation_context_truncated: false }
  }
  const next = truncateJsonStrings(copy, maxString)
  return {
    generation_context: next.value as GenerationContext,
    generation_context_truncated: next.truncated,
  }
}

export function asGenerationContext(raw: unknown): GenerationContext | null {
  return isPlainObject(raw) ? raw : null
}
