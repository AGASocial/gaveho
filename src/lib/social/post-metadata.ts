/**
 * Agent/producer post metadata: hard validation for API writes, soft normalization for UI.
 *
 * Hard rules (422): plain JSON object; ≤32 KiB UTF-8; depth ≤8; key-count sanity;
 * no prototype-pollution keys at any depth; JSON-serializable values only.
 *
 * Recommended fields are soft: wrong types that are "obviously wrong" (e.g. tags not
 * an array of strings, duration_sec not a finite number ≥ 0, string fields > 20k chars)
 * also 422. Extra custom keys are allowed. Display uses normalizeMetadataForDisplay,
 * which ignores malformed recommended fields instead of crashing.
 */

export const METADATA_MAX_BYTES = 32 * 1024
export const METADATA_MAX_DEPTH = 8
/** Total object keys across the whole tree (sanity). */
export const METADATA_MAX_KEYS = 200
/** Max string length for recommended string fields (hard when field is present). */
export const METADATA_RECOMMENDED_STRING_MAX = 20_000

export const PROTOTYPE_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** Documented optional fields — not required; extra keys allowed. */
export type RecommendedPostMetadata = {
  topic?: string
  category?: string
  style?: string
  hook?: string
  script?: string
  cta?: string
  duration_sec?: number
  voice?: string
  music_style?: string
  producer?: string
  series?: string
  tags?: string[]
  sources?: Array<string | { title?: string; url: string }>
  notes?: string
}

export type PostMetadata = RecommendedPostMetadata & Record<string, unknown>

export type MetadataValidationError = { ok: false; error: string }
export type MetadataValidationOk = { ok: true; value: Record<string, unknown> }

const RECOMMENDED_STRING_FIELDS = [
  'topic',
  'category',
  'style',
  'hook',
  'script',
  'cta',
  'voice',
  'music_style',
  'producer',
  'series',
  'notes',
] as const

function utf8ByteLength(s: string): number {
  return new TextEncoder().encode(s).length
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/** Walk the tree: depth, key count, pollution keys, JSON-ish values. */
function walkHardRules(
  value: unknown,
  depth: number,
  counts: { keys: number },
): string | null {
  if (depth > METADATA_MAX_DEPTH) {
    return `metadata nesting depth must be ≤ ${METADATA_MAX_DEPTH}.`
  }
  if (value === null) return null
  const t = typeof value
  if (t === 'string' || t === 'number' || t === 'boolean') {
    if (t === 'number' && !Number.isFinite(value as number)) {
      return 'metadata must not contain non-finite numbers (NaN/Infinity).'
    }
    return null
  }
  if (t !== 'object') {
    return 'metadata must only contain JSON values (objects, arrays, strings, numbers, booleans, null).'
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
      return `metadata must not include reserved key "${k}".`
    }
    counts.keys += 1
    if (counts.keys > METADATA_MAX_KEYS) {
      return `metadata has too many keys (max ${METADATA_MAX_KEYS}).`
    }
    const err = walkHardRules(v, depth + 1, counts)
    if (err) return err
  }
  return null
}

function validateRecommendedSoft(obj: Record<string, unknown>): string | null {
  for (const field of RECOMMENDED_STRING_FIELDS) {
    if (!(field in obj) || obj[field] === undefined || obj[field] === null) continue
    const v = obj[field]
    if (typeof v !== 'string') {
      return `metadata.${field} must be a string when present.`
    }
    if (v.length > METADATA_RECOMMENDED_STRING_MAX) {
      return `metadata.${field} must be ≤ ${METADATA_RECOMMENDED_STRING_MAX} characters.`
    }
  }

  if ('duration_sec' in obj && obj.duration_sec !== undefined && obj.duration_sec !== null) {
    const n = obj.duration_sec
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) {
      return 'metadata.duration_sec must be a finite number ≥ 0 when present.'
    }
  }

  if ('tags' in obj && obj.tags !== undefined && obj.tags !== null) {
    if (!Array.isArray(obj.tags) || obj.tags.some((t) => typeof t !== 'string')) {
      return 'metadata.tags must be an array of strings when present.'
    }
  }

  if ('sources' in obj && obj.sources !== undefined && obj.sources !== null) {
    if (!Array.isArray(obj.sources)) {
      return 'metadata.sources must be an array when present.'
    }
    for (let i = 0; i < obj.sources.length; i++) {
      const s = obj.sources[i]
      if (typeof s === 'string') continue
      if (!isPlainObject(s) || typeof s.url !== 'string') {
        return `metadata.sources[${i}] must be a string or { url: string, title?: string }.`
      }
      if (s.title !== undefined && typeof s.title !== 'string') {
        return `metadata.sources[${i}].title must be a string when present.`
      }
    }
  }

  return null
}

export type ValidateMetadataOptions = {
  /**
   * When true (PATCH merge/replace), top-level JSON null values are kept so keys can be deleted.
   * When false (create), top-level nulls are stripped from the returned value.
   */
  allowTopLevelNulls?: boolean
}

/**
 * Validate metadata for create / PATCH (when setting an object).
 * Whole-value `null` is not accepted here — callers treat it as "absent" (create) or "clear all" (PATCH).
 */
export function validateMetadata(
  raw: unknown,
  opts: ValidateMetadataOptions = {},
): MetadataValidationOk | MetadataValidationError {
  if (raw === null || raw === undefined) {
    return { ok: false, error: 'metadata must be a JSON object.' }
  }
  if (Array.isArray(raw)) {
    return { ok: false, error: 'metadata must be a JSON object, not an array.' }
  }
  if (typeof raw !== 'object') {
    return { ok: false, error: 'metadata must be a JSON object.' }
  }

  let serialized: string
  try {
    serialized = JSON.stringify(raw)
  } catch {
    return { ok: false, error: 'metadata must be JSON-serializable.' }
  }
  if (serialized === undefined) {
    return { ok: false, error: 'metadata must be a JSON object.' }
  }
  if (utf8ByteLength(serialized) > METADATA_MAX_BYTES) {
    return { ok: false, error: `metadata must be ≤ ${METADATA_MAX_BYTES} bytes (UTF-8 JSON).` }
  }

  const counts = { keys: 0 }
  const hard = walkHardRules(raw, 1, counts)
  if (hard) return { ok: false, error: hard }

  const obj = raw as Record<string, unknown>
  const soft = validateRecommendedSoft(obj)
  if (soft) return { ok: false, error: soft }

  // Re-parse via JSON to drop non-enumerable junk and guarantee a plain object.
  const value = JSON.parse(serialized) as Record<string, unknown>
  if (!opts.allowTopLevelNulls) {
    for (const k of Object.keys(value)) {
      if (value[k] === null) delete value[k]
    }
  }
  return { ok: true, value }
}

/**
 * Parse optional `metadata` on create: missing/undefined → absent; null treated as absent;
 * otherwise validate as object.
 */
export function parseOptionalCreateMetadata(
  body: Record<string, unknown>,
): { ok: true; metadata: Record<string, unknown> | undefined } | MetadataValidationError {
  if (!('metadata' in body) || body.metadata === undefined || body.metadata === null) {
    return { ok: true, metadata: undefined }
  }
  const v = validateMetadata(body.metadata)
  if (!v.ok) return v
  return { ok: true, metadata: v.value }
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

function asNonNegFinite(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined
}

function asStringArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined
  const out = v.filter((x): x is string => typeof x === 'string')
  return out.length === v.length ? out : undefined
}

function asSources(
  v: unknown,
): Array<string | { title?: string; url: string }> | undefined {
  if (!Array.isArray(v)) return undefined
  const out: Array<string | { title?: string; url: string }> = []
  for (const s of v) {
    if (typeof s === 'string') {
      out.push(s)
      continue
    }
    if (isPlainObject(s) && typeof s.url === 'string') {
      const item: { title?: string; url: string } = { url: s.url }
      if (typeof s.title === 'string') item.title = s.title
      out.push(item)
      continue
    }
    return undefined
  }
  return out
}

/**
 * Lenient display normalization: returns a plain object with only well-typed recommended
 * fields filled when present; keeps other keys as-is when they are JSON-safe. Never throws.
 */
export function normalizeMetadataForDisplay(raw: unknown): Record<string, unknown> | null {
  if (!isPlainObject(raw)) return null
  let copy: Record<string, unknown>
  try {
    copy = JSON.parse(JSON.stringify(raw)) as Record<string, unknown>
  } catch {
    return null
  }

  const normalized: Record<string, unknown> = { ...copy }

  for (const field of RECOMMENDED_STRING_FIELDS) {
    const s = asString(copy[field])
    if (s !== undefined) normalized[field] = s
    else delete normalized[field]
  }

  const duration = asNonNegFinite(copy.duration_sec)
  if (duration !== undefined) normalized.duration_sec = duration
  else delete normalized.duration_sec

  const tags = asStringArray(copy.tags)
  if (tags !== undefined) normalized.tags = tags
  else delete normalized.tags

  const sources = asSources(copy.sources)
  if (sources !== undefined) normalized.sources = sources
  else delete normalized.sources

  return normalized
}

/** Compact fields for Rendimiento table rows (bounded). */
export type MetadataCompact = {
  producer: string | null
  style: string | null
  category: string | null
  duration_sec: number | null
  topic: string | null
  series: string | null
  tags: string[]
  hook: string | null
}

const COMPACT_HOOK_MAX = 200
const COMPACT_TOPIC_MAX = 120

export function compactMetadataFields(raw: unknown): MetadataCompact {
  const n = normalizeMetadataForDisplay(raw)
  const trunc = (s: string | undefined, max: number) =>
    s == null ? null : s.length > max ? `${s.slice(0, max)}…` : s
  return {
    producer: asString(n?.producer) ?? null,
    style: asString(n?.style) ?? null,
    category: asString(n?.category) ?? null,
    duration_sec: asNonNegFinite(n?.duration_sec) ?? null,
    topic: trunc(asString(n?.topic), COMPACT_TOPIC_MAX),
    series: asString(n?.series) ?? null,
    tags: asStringArray(n?.tags) ?? [],
    hook: trunc(asString(n?.hook), COMPACT_HOOK_MAX),
  }
}

export function isMetadataStorageUnavailableError(
  error: { code?: string; message?: string } | null | undefined,
): boolean {
  if (!error) return false
  // Missing column
  if (error.code === '42703' || error.code === 'PGRST204') return true
  // Missing RPC
  if (error.code === '42883' || error.code === 'PGRST202') return true
  const msg = (error.message ?? '').toLowerCase()
  return (
    (msg.includes('column') && msg.includes('does not exist')) ||
    (msg.includes('could not find') && msg.includes('column') && msg.includes('schema cache')) ||
    (msg.includes('could not find') && msg.includes('function')) ||
    (msg.includes('function') && msg.includes('does not exist')) ||
    msg.includes('gaveho_patch_social_post_metadata')
  )
}

/**
 * True when Postgres rejected metadata for size/shape:
 * - RPC `gaveho_metadata_too_large` (merged result > 32 KiB)
 * - CHECK `gaveho_social_posts_metadata_object_check` (23514, e.g. > 64 KiB or non-object)
 */
export function isMetadataConstraintViolationError(
  error: { code?: string; message?: string } | null | undefined,
): boolean {
  if (!error) return false
  if (error.code === '23514') return true
  const msg = (error.message ?? '').toLowerCase()
  return (
    msg.includes('gaveho_metadata_too_large') ||
    (msg.includes('metadata exceeds') && msg.includes('32768')) ||
    msg.includes('gaveho_social_posts_metadata_object_check')
  )
}

export const METADATA_SIZE_LIMIT_MESSAGE = `metadata must be ≤ ${METADATA_MAX_BYTES} bytes (UTF-8 JSON).`

export const METADATA_STORAGE_UNAVAILABLE = 'metadata storage not available'

/** Max string length for agent LIST payloads (full object on insights / write responses). */
export const METADATA_LIST_STRING_MAX = 500

/**
 * Truncate long string values for list payloads; returns whether any field was shortened.
 * Full metadata is available on insights and on create/PATCH responses.
 */
export function truncateMetadataForList(
  raw: unknown,
  maxString = METADATA_LIST_STRING_MAX,
): { metadata: Record<string, unknown> | null; metadata_truncated: boolean } {
  const n = normalizeMetadataForDisplay(raw)
  if (!n) return { metadata: null, metadata_truncated: false }
  let metadata_truncated = false
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(n)) {
    if (typeof v === 'string' && v.length > maxString) {
      out[k] = `${v.slice(0, maxString)}…`
      metadata_truncated = true
    } else {
      out[k] = v
    }
  }
  return { metadata: out, metadata_truncated }
}
