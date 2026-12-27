/**
 * Live creative playbook (per social account): validation, storage, and 503 mapping
 * when the playbook tables / upsert RPC have not been migrated yet.
 */

import { supabaseAdmin } from '@/lib/supabase'
import { PROTOTYPE_POLLUTION_KEYS } from './post-metadata'
import { PRODUCER_SLUG_RE } from './producer-context'

export const PLAYBOOK_PROMPT_MAX_BYTES = 50 * 1024
export const PLAYBOOK_SOURCE_STATS_MAX_BYTES = 32 * 1024
export const PLAYBOOK_CHANGE_SUMMARY_MAX = 500
export const PLAYBOOK_UPDATED_BY_MAX = 64
export const PLAYBOOK_HISTORY_LIMIT = 10
export const PLAYBOOK_STORAGE_UNAVAILABLE = 'playbook storage not available'

export const PLAYBOOK_PROMPT_EMPTY_MESSAGE = 'prompt_markdown must be a non-empty string.'
export const PLAYBOOK_PROMPT_SIZE_MESSAGE = `prompt_markdown must be ≤ ${PLAYBOOK_PROMPT_MAX_BYTES} bytes (UTF-8).`
export const PLAYBOOK_RESERVED_UPDATED_BY = new Set(['admin', 'seed'])

export type PlaybookError = { ok: false; error: string; status: number }

export type SocialPlaybookRow = {
  id: string
  account_id: string
  prompt_markdown: string
  version: number
  source_stats: Record<string, unknown> | null
  change_summary: string | null
  updated_by: string | null
  created_at: string
  updated_at: string
}

export type SocialPlaybookHistoryRow = {
  version: number
  created_at: string
  updated_by: string | null
  change_summary: string | null
  prompt_markdown: string
}

export type PlaybookWriteInput = {
  prompt_markdown: string
  change_summary: string | null
  updated_by: string
  source_stats: Record<string, unknown> | null
  /** When true, the RPC keeps the stored source_stats. Omitted field in the PUT body. */
  keep_source_stats: boolean
}

export type ParsePlaybookWriteOptions = {
  /** Agent PUTs must not impersonate reserved identities such as admin or seed. */
  rejectReservedUpdatedBy?: boolean
}

export type PlaybookStore = {
  getByAccountId(accountId: string): Promise<SocialPlaybookRow | null>
  listHistory(accountId: string, limit?: number): Promise<SocialPlaybookHistoryRow[]>
  upsert(accountId: string, input: PlaybookWriteInput): Promise<SocialPlaybookRow>
}

export class PlaybookStoreError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

const PLAYBOOK_COLS =
  'id,account_id,prompt_markdown,version,source_stats,change_summary,updated_by,created_at,updated_at'
const HISTORY_COLS = 'version,created_at,updated_by,change_summary,prompt_markdown'

function utf8ByteLength(s: string): number {
  return new TextEncoder().encode(s).length
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

export function isPlaybookStorageUnavailableError(
  error: { code?: string; message?: string } | null | undefined,
): boolean {
  if (!error) return false
  if (
    error.code === '42P01' ||
    error.code === '42883' ||
    error.code === 'PGRST202' ||
    error.code === 'PGRST205'
  ) {
    return true
  }
  const msg = (error.message ?? '').toLowerCase()
  const missingTableOrFunction =
    (msg.includes('could not find') && msg.includes('function')) ||
    (msg.includes('could not find') && msg.includes('table') && msg.includes('schema cache')) ||
    (msg.includes('relation') && msg.includes('does not exist')) ||
    (msg.includes('function') && msg.includes('does not exist')) ||
    (msg.includes('table') && msg.includes('does not exist'))
  return missingTableOrFunction
}

export function parsePlaybookPrompt(raw: unknown): { ok: true; value: string } | PlaybookError {
  if (typeof raw !== 'string') {
    return { ok: false, error: PLAYBOOK_PROMPT_EMPTY_MESSAGE, status: 422 }
  }
  const value = raw.replace(/^\uFEFF/, '')
  if (!value.trim()) {
    return { ok: false, error: PLAYBOOK_PROMPT_EMPTY_MESSAGE, status: 422 }
  }
  if (utf8ByteLength(value) > PLAYBOOK_PROMPT_MAX_BYTES) {
    return { ok: false, error: PLAYBOOK_PROMPT_SIZE_MESSAGE, status: 422 }
  }
  return { ok: true, value }
}

export function parseChangeSummary(raw: unknown): { ok: true; value: string | null } | PlaybookError {
  if (raw === undefined || raw === null) return { ok: true, value: null }
  if (typeof raw !== 'string') {
    return { ok: false, error: 'change_summary must be a string.', status: 422 }
  }
  const value = raw.trim()
  if (!value) return { ok: true, value: null }
  if (value.length > PLAYBOOK_CHANGE_SUMMARY_MAX) {
    return {
      ok: false,
      error: `change_summary must be ≤ ${PLAYBOOK_CHANGE_SUMMARY_MAX} characters.`,
      status: 422,
    }
  }
  return { ok: true, value }
}

export function parseUpdatedBy(
  raw: unknown,
  fallback: string,
  options: ParsePlaybookWriteOptions = {},
): { ok: true; value: string } | PlaybookError {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: fallback }
  if (typeof raw !== 'string') {
    return { ok: false, error: 'updated_by must be a string.', status: 422 }
  }
  const slug = raw.trim().toLowerCase()
  if (!slug || slug.length > PLAYBOOK_UPDATED_BY_MAX || !PRODUCER_SLUG_RE.test(slug)) {
    return {
      ok: false,
      error: 'updated_by must be a lowercase slug (a-z, 0-9, ., _, -), 1–64 chars, starting with a letter or digit.',
      status: 422,
    }
  }
  if (options.rejectReservedUpdatedBy && PLAYBOOK_RESERVED_UPDATED_BY.has(slug)) {
    return {
      ok: false,
      error: 'updated_by cannot be a reserved value (admin, seed).',
      status: 422,
    }
  }
  return { ok: true, value: slug }
}

function walkSourceStats(value: unknown, depth: number, counts: { keys: number }): string | null {
  if (depth > 8) return 'source_stats nesting depth must be ≤ 8.'
  if (value === null) return null
  const t = typeof value
  if (t === 'string' || t === 'number' || t === 'boolean') {
    if (t === 'number' && !Number.isFinite(value as number)) {
      return 'source_stats must not contain non-finite numbers (NaN/Infinity).'
    }
    return null
  }
  if (t !== 'object') {
    return 'source_stats must only contain JSON values (objects, arrays, strings, numbers, booleans, null).'
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const err = walkSourceStats(item, depth + 1, counts)
      if (err) return err
    }
    return null
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(k)) {
      return `source_stats must not include reserved key "${k}".`
    }
    counts.keys += 1
    if (counts.keys > 200) return 'source_stats has too many keys (max 200).'
    const err = walkSourceStats(v, depth + 1, counts)
    if (err) return err
  }
  return null
}

export function parseSourceStats(
  raw: unknown,
): { ok: true; value: Record<string, unknown> | null } | PlaybookError {
  if (raw === undefined || raw === null) return { ok: true, value: null }
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'source_stats must be a JSON object.', status: 422 }
  }
  let serialized: string
  try {
    serialized = JSON.stringify(raw)
  } catch {
    return { ok: false, error: 'source_stats must be JSON-serializable.', status: 422 }
  }
  if (utf8ByteLength(serialized) > PLAYBOOK_SOURCE_STATS_MAX_BYTES) {
    return {
      ok: false,
      error: `source_stats must be ≤ ${PLAYBOOK_SOURCE_STATS_MAX_BYTES} bytes (UTF-8 JSON).`,
      status: 422,
    }
  }
  const hard = walkSourceStats(raw, 1, { keys: 0 })
  if (hard) return { ok: false, error: hard, status: 422 }
  return { ok: true, value: JSON.parse(serialized) as Record<string, unknown> }
}

function sourceStatsOmitted(body: Record<string, unknown>): boolean {
  return !Object.prototype.hasOwnProperty.call(body, 'source_stats')
}

export function parsePlaybookWriteBody(
  body: Record<string, unknown>,
  updatedByFallback: string,
  options: ParsePlaybookWriteOptions = {},
): { ok: true; value: PlaybookWriteInput } | PlaybookError {
  const prompt = parsePlaybookPrompt(body.prompt_markdown)
  if (!prompt.ok) return prompt
  const summary = parseChangeSummary(body.change_summary)
  if (!summary.ok) return summary
  const fallback =
    options.rejectReservedUpdatedBy && PLAYBOOK_RESERVED_UPDATED_BY.has(updatedByFallback)
      ? 'agent'
      : updatedByFallback
  const updatedBy = parseUpdatedBy(body.updated_by, fallback, options)
  if (!updatedBy.ok) return updatedBy
  const keepSourceStats = sourceStatsOmitted(body)
  const stats = keepSourceStats
    ? ({ ok: true as const, value: null })
    : parseSourceStats(body.source_stats)
  if (!stats.ok) return stats
  return {
    ok: true,
    value: {
      prompt_markdown: prompt.value,
      change_summary: summary.value,
      updated_by: updatedBy.value,
      source_stats: stats.value,
      keep_source_stats: keepSourceStats,
    },
  }
}

/** Slug-ish caller identity. Never returns the API key itself. */
export function slugifyUpdatedBy(raw: string | null | undefined, fallback = 'agent'): string {
  if (!raw) return fallback
  const slug = raw.trim().toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9._-]/g, '')
  const clipped = slug.replace(/^[^a-z0-9]+/, '').slice(0, PLAYBOOK_UPDATED_BY_MAX)
  if (clipped && PRODUCER_SLUG_RE.test(clipped)) return clipped
  return fallback
}

function asPlaybookRow(raw: unknown): SocialPlaybookRow | null {
  if (!isPlainObject(raw)) return null
  if (typeof raw.id !== 'string' || typeof raw.account_id !== 'string') return null
  if (typeof raw.prompt_markdown !== 'string' || typeof raw.version !== 'number') return null
  return {
    id: raw.id,
    account_id: raw.account_id,
    prompt_markdown: raw.prompt_markdown,
    version: raw.version,
    source_stats: isPlainObject(raw.source_stats) ? raw.source_stats : null,
    change_summary: typeof raw.change_summary === 'string' ? raw.change_summary : null,
    updated_by: typeof raw.updated_by === 'string' ? raw.updated_by : null,
    created_at: typeof raw.created_at === 'string' ? raw.created_at : new Date().toISOString(),
    updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : new Date().toISOString(),
  }
}

function asHistoryRow(raw: unknown): SocialPlaybookHistoryRow | null {
  if (!isPlainObject(raw)) return null
  if (typeof raw.version !== 'number' || typeof raw.prompt_markdown !== 'string') return null
  return {
    version: raw.version,
    created_at: typeof raw.created_at === 'string' ? raw.created_at : '',
    updated_by: typeof raw.updated_by === 'string' ? raw.updated_by : null,
    change_summary: typeof raw.change_summary === 'string' ? raw.change_summary : null,
    prompt_markdown: raw.prompt_markdown,
  }
}

let storeForTests: PlaybookStore | null = null

export function setPlaybookStoreForTests(store: PlaybookStore | null) {
  storeForTests = store
}

function liveStore(): PlaybookStore {
  if (storeForTests) return storeForTests
  return {
    async getByAccountId(accountId) {
      const { data, error } = await supabaseAdmin()
        .from('gaveho_social_playbooks')
        .select(PLAYBOOK_COLS)
        .eq('account_id', accountId)
        .maybeSingle()
      if (error) {
        if (isPlaybookStorageUnavailableError(error)) {
          throw new PlaybookStoreError(503, PLAYBOOK_STORAGE_UNAVAILABLE)
        }
        console.error('[playbook] get:', error.message)
        throw new PlaybookStoreError(500, 'Could not load playbook.')
      }
      return asPlaybookRow(data)
    },
    async listHistory(accountId, limit = PLAYBOOK_HISTORY_LIMIT) {
      const { data, error } = await supabaseAdmin()
        .from('gaveho_social_playbook_history')
        .select(HISTORY_COLS)
        .eq('account_id', accountId)
        .order('version', { ascending: false })
        .limit(limit)
      if (error) {
        if (isPlaybookStorageUnavailableError(error)) {
          throw new PlaybookStoreError(503, PLAYBOOK_STORAGE_UNAVAILABLE)
        }
        console.error('[playbook] history:', error.message)
        throw new PlaybookStoreError(500, 'Could not load playbook history.')
      }
      return (data ?? []).map(asHistoryRow).filter((row): row is SocialPlaybookHistoryRow => row !== null)
    },
    async upsert(accountId, input) {
      const { data, error } = await supabaseAdmin().rpc('gaveho_upsert_social_playbook', {
        p_account_id: accountId,
        p_prompt_markdown: input.prompt_markdown,
        p_source_stats: input.keep_source_stats ? null : input.source_stats,
        p_change_summary: input.change_summary,
        p_updated_by: input.updated_by,
        p_keep_source_stats: input.keep_source_stats,
      })
      if (error) {
        // CHECK/FK/unique messages include the relation name; map those before missing-object 503s.
        if (error.code === '23514' || error.code === '22023') {
          throw new PlaybookStoreError(422, 'Playbook rejected by storage constraints.')
        }
        // Missing 6-arg RPC (follow-up migration not applied) is PGRST202 / 42883 → 503.
        if (isPlaybookStorageUnavailableError(error)) {
          throw new PlaybookStoreError(503, PLAYBOOK_STORAGE_UNAVAILABLE)
        }
        console.error('[playbook] upsert rpc:', error.message)
        throw new PlaybookStoreError(500, 'Could not save playbook.')
      }
      const row = asPlaybookRow(data)
      if (!row) throw new PlaybookStoreError(500, 'Could not save playbook.')
      return row
    },
  }
}

export async function getSocialPlaybook(accountId: string): Promise<SocialPlaybookRow | null> {
  return liveStore().getByAccountId(accountId)
}

export async function listSocialPlaybookHistory(
  accountId: string,
  limit = PLAYBOOK_HISTORY_LIMIT,
): Promise<SocialPlaybookHistoryRow[]> {
  return liveStore().listHistory(accountId, limit)
}

export async function upsertSocialPlaybook(
  accountId: string,
  input: PlaybookWriteInput,
): Promise<SocialPlaybookRow> {
  return liveStore().upsert(accountId, input)
}

export function playbookJson(
  account: { id: string; username: string | null; platform: string },
  row: SocialPlaybookRow,
) {
  return {
    account_id: row.account_id,
    username: account.username,
    platform: account.platform,
    version: row.version,
    updated_at: row.updated_at,
    updated_by: row.updated_by,
    change_summary: row.change_summary,
    prompt_markdown: row.prompt_markdown,
    source_stats: row.source_stats,
  }
}
