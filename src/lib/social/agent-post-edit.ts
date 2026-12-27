import { scopeAllows, type AgentScope } from './agent-keys'
import { validateMetadata } from './post-metadata'
import {
  parsePatchGenerationContext,
  parsePatchProducer,
  type PatchGenerationContextOp,
  type PatchProducerOp,
} from './producer-context'
import { MAX_CAPTION } from './validation'

export const AGENT_POST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const PATCH_EDITABLE_FIELDS = new Set(['caption', 'scheduled_at', 'status'])
const PATCH_ALLOWED_FIELDS = new Set([
  ...PATCH_EDITABLE_FIELDS,
  'metadata',
  'metadata_replace',
  'producer',
  'generation_context',
  'prompts',
])

export type EditablePost = {
  status: string
  caption: string
  scheduled_at: string | null
  media_type?: string | null
}

export type PatchUpdates = {
  caption?: string
  scheduled_at?: string | null
  status?: 'draft' | 'scheduled'
}

export type MetadataPatchOp =
  | { kind: 'clear' }
  | { kind: 'merge'; value: Record<string, unknown> }
  | { kind: 'replace'; value: Record<string, unknown> }

export type ParsedAgentPatch =
  | {
      ok: true
      updates: PatchUpdates
      metadata: MetadataPatchOp | null
      producer: PatchProducerOp
      generationContext: PatchGenerationContextOp
      hasEditableFields: boolean
    }
  | { ok: false; status: number; error: string }

export function isValidAgentPostId(id: string): boolean {
  return Boolean(id) && AGENT_POST_ID_RE.test(id)
}

/** 404 if missing, 403 if out of scope. Call after a successful DB load. */
export function agentPostAccessError(
  scope: AgentScope,
  post: { account_id: string } | null,
): { status: 403 | 404; error: string } | null {
  if (!post) return { status: 404, error: 'Post not found.' }
  if (!scopeAllows(scope, post.account_id)) {
    return { status: 403, error: 'This API key is not allowed to access that post.' }
  }
  return null
}

export function canMutateAgentPostStatus(status: string): boolean {
  return status === 'draft' || status === 'scheduled'
}

export function atomicMutationConflict(kind: 'edit' | 'delete'): { status: 409; error: string } {
  if (kind === 'edit') {
    return { status: 409, error: 'Post is no longer editable (may have been picked up by the scheduler).' }
  }
  return { status: 409, error: 'Post is no longer deletable (may have been picked up by the scheduler).' }
}

/** When an atomic PATCH/DELETE `.select()` returns 0 rows (race with publisher), treat as 409. */
export function interpretAtomicMutation<T>(
  row: T | null,
  kind: 'edit' | 'delete',
): { ok: true; row: T } | { ok: false; status: 409; error: string } {
  if (row) return { ok: true, row }
  return { ok: false, ...atomicMutationConflict(kind) }
}

/**
 * Validate a PATCH body against the current post and return DB updates + optional metadata op.
 *
 * Editable fields (caption, scheduled_at, status): only for draft/scheduled (caller enforces 409).
 * Metadata: allowed on any status. Semantics:
 * - default = shallow merge (top-level keys overwrite/insert; top-level null deletes key)
 * - metadata_replace: true = replace entire object (null-valued keys dropped)
 * - metadata: null = clear all (column → null)
 * - metadata_replace without metadata → 422
 *
 * Validates the FINAL resulting editable state: scheduled requires a non-null future scheduled_at
 * and a non-empty caption (same rule as parseCreatePost). Stories may have an empty caption.
 */
export function parseAgentPatchBody(
  body: unknown,
  post: EditablePost,
  now = new Date(),
): ParsedAgentPatch {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, error: 'Body must be JSON.' }
  }
  const raw = body as Record<string, unknown>

  const unknown = Object.keys(raw).filter((k) => !PATCH_ALLOWED_FIELDS.has(k))
  if (unknown.length > 0) {
    return { ok: false, status: 422, error: `Unknown field(s): ${unknown.join(', ')}.` }
  }

  if ('metadata_replace' in raw && !('metadata' in raw)) {
    return { ok: false, status: 422, error: 'metadata_replace requires metadata.' }
  }
  if ('metadata_replace' in raw && typeof raw.metadata_replace !== 'boolean') {
    return { ok: false, status: 422, error: 'metadata_replace must be a boolean.' }
  }

  let metadata: MetadataPatchOp | null = null
  if ('metadata' in raw) {
    if (raw.metadata === null) {
      if (raw.metadata_replace === true) {
        return { ok: false, status: 422, error: 'metadata_replace cannot be used with metadata: null (clear).' }
      }
      metadata = { kind: 'clear' }
    } else {
      const validated = validateMetadata(raw.metadata, { allowTopLevelNulls: true })
      if (!validated.ok) return { ok: false, status: 422, error: validated.error }
      metadata =
        raw.metadata_replace === true
          ? { kind: 'replace', value: validated.value }
          : { kind: 'merge', value: validated.value }
    }
  }

  const updates: PatchUpdates = {}
  const hasEditableFields = [...PATCH_EDITABLE_FIELDS].some((k) => k in raw)

  if ('caption' in raw) {
    if (typeof raw.caption !== 'string') return { ok: false, status: 422, error: 'caption must be a string.' }
    const caption = raw.caption.trim()
    if (caption.length > MAX_CAPTION) {
      return { ok: false, status: 422, error: `Caption must be ≤ ${MAX_CAPTION} characters.` }
    }
    updates.caption = caption
  }

  if ('scheduled_at' in raw) {
    if (raw.scheduled_at === null) {
      updates.scheduled_at = null
      updates.status = 'draft'
    } else {
      if (typeof raw.scheduled_at !== 'string') {
        return { ok: false, status: 422, error: 'scheduled_at must be an ISO 8601 date string or null.' }
      }
      const scheduledAt = new Date(raw.scheduled_at)
      if (Number.isNaN(scheduledAt.getTime())) {
        return { ok: false, status: 422, error: 'scheduled_at must be a valid ISO 8601 date string.' }
      }
      if (scheduledAt.getTime() < now.getTime() + 60_000) {
        return { ok: false, status: 422, error: 'scheduled_at must be at least 1 minute in the future.' }
      }
      updates.scheduled_at = scheduledAt.toISOString()
      if (post.status === 'draft') updates.status = 'scheduled'
    }
  }

  if ('status' in raw) {
    if (raw.status !== 'draft' && raw.status !== 'scheduled') {
      return { ok: false, status: 422, error: 'status can only be changed to draft or scheduled.' }
    }
    if (raw.status === 'draft') {
      updates.status = 'draft'
      updates.scheduled_at = null
    } else {
      updates.status = 'scheduled'
    }
  }

  const producerParsed = parsePatchProducer(raw)
  if (!producerParsed.ok) return { ok: false, status: 422, error: producerParsed.error }
  const generationParsed = parsePatchGenerationContext(raw)
  if (!generationParsed.ok) return { ok: false, status: 422, error: generationParsed.error }

  if (
    !hasEditableFields &&
    !metadata &&
    producerParsed.op.kind === 'absent' &&
    generationParsed.op.kind === 'absent'
  ) {
    return { ok: false, status: 422, error: 'No valid fields to update.' }
  }

  if (hasEditableFields) {
    const finalStatus = updates.status ?? post.status
    const finalScheduledAt = 'scheduled_at' in updates ? updates.scheduled_at ?? null : post.scheduled_at
    const finalCaption = updates.caption ?? post.caption

    if (finalStatus === 'scheduled') {
      if (!finalScheduledAt) {
        return { ok: false, status: 422, error: 'Cannot set status to scheduled without a scheduled_at time.' }
      }
      const when = new Date(finalScheduledAt)
      if (Number.isNaN(when.getTime()) || when.getTime() < now.getTime() + 60_000) {
        return { ok: false, status: 422, error: 'scheduled_at must be at least 1 minute in the future.' }
      }
      if (!finalCaption.trim() && post.media_type !== 'story') {
        return { ok: false, status: 422, error: 'Caption is required to publish.' }
      }
    }
  }

  return {
    ok: true,
    updates,
    metadata,
    producer: producerParsed.op,
    generationContext: generationParsed.op,
    hasEditableFields,
  }
}
