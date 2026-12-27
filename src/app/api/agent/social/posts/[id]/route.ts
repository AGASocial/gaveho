import { NextResponse } from 'next/server'
import { noStoreHeaders } from '@/lib/admin/auth'
import { requireAgentApi } from '@/lib/social/agent-auth'
import {
  agentPostAccessError,
  canMutateAgentPostStatus,
  interpretAtomicMutation,
  isValidAgentPostId,
  parseAgentPatchBody,
} from '@/lib/social/agent-post-edit'
import {
  clearSocialPostMetadata,
  lookupAgentKeyName,
  patchSocialPostMetadata,
  patchSocialPostProducerContext,
  PostError,
} from '@/lib/social/posts'
import { isUndefinedColumnError } from '@/lib/supabase-errors'
import { supabaseAdmin } from '@/lib/supabase'

export const dynamic = 'force-dynamic'

const err = (status: number, error: string) => NextResponse.json({ error }, { status, headers: noStoreHeaders })

type PostRow = {
  id: string
  account_id: string
  status: string
  caption: string
  media_urls: string[]
  media_type: string
  cover_url: string | null
  scheduled_at: string | null
  metadata?: Record<string, unknown> | null
  producer?: string | null
  agent_key_id?: string | null
  generation_context?: Record<string, unknown> | null
}

const SELECT_WITH_PRODUCER =
  'id,account_id,status,caption,media_urls,media_type,cover_url,scheduled_at,metadata,producer,agent_key_id,generation_context'
const SELECT_WITH_META =
  'id,account_id,status,caption,media_urls,media_type,cover_url,scheduled_at,metadata'
const SELECT_NO_META = 'id,account_id,status,caption,media_urls,media_type,cover_url,scheduled_at'

async function getPost(postId: string): Promise<{ ok: true; post: PostRow | null } | { ok: false }> {
  try {
    let { data, error } = await supabaseAdmin()
      .from('gaveho_social_posts')
      .select(SELECT_WITH_PRODUCER)
      .eq('id', postId)
      .maybeSingle<PostRow>()
    if (error && isUndefinedColumnError(error)) {
      ;({ data, error } = await supabaseAdmin()
        .from('gaveho_social_posts')
        .select(SELECT_WITH_META)
        .eq('id', postId)
        .maybeSingle<PostRow>())
    }
    if (error && isUndefinedColumnError(error)) {
      ;({ data, error } = await supabaseAdmin()
        .from('gaveho_social_posts')
        .select(SELECT_NO_META)
        .eq('id', postId)
        .maybeSingle<PostRow>())
    }
    if (error) {
      console.error('[agent-social] getPost error:', error)
      return { ok: false }
    }
    return { ok: true, post: data }
  } catch (e) {
    console.error('[agent-social] getPost error:', e)
    return { ok: false }
  }
}

function postResponse(row: PostRow, agentKeyName: string | null = null) {
  return {
    id: row.id,
    account_id: row.account_id,
    status: row.status,
    caption: row.caption,
    scheduled_at: row.scheduled_at,
    media_urls: row.media_urls,
    media_type: row.media_type,
    ...(row.media_type === 'reel' ? { cover_url: row.cover_url } : {}),
    metadata: row.metadata ?? null,
    producer: row.producer ?? null,
    agent_key_id: row.agent_key_id ?? null,
    agent_key_name: agentKeyName,
    generation_context: row.generation_context ?? null,
  }
}

// PATCH /api/agent/social/posts/{id}
// Editable fields (caption/scheduled_at/status): draft|scheduled only.
// metadata / producer / generation_context: any status (incl. published/publishing/failed).
// Context-only patches do not require draft/scheduled and are independent of publisher claim races.
// Combined patches: editable update first, then metadata/producer (409 claim race → context not applied).
export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  const scope = await requireAgentApi(request)
  if (scope instanceof NextResponse) return scope

  const { id: postId } = await context.params
  if (!isValidAgentPostId(postId)) return err(422, 'Invalid post id.')

  const loaded = await getPost(postId)
  if (!loaded.ok) return err(500, 'Could not load post.')

  const access = agentPostAccessError(scope, loaded.post)
  if (access) return err(access.status, access.error)
  const post = loaded.post!

  const body = await request.json().catch(() => null)
  const parsed = parseAgentPatchBody(body, post)
  if (!parsed.ok) return err(parsed.status, parsed.error)

  // Non-editable statuses: only metadata / producer / generation_context may be patched.
  if (parsed.hasEditableFields && !canMutateAgentPostStatus(post.status)) {
    return err(409, `Cannot edit a post that is ${post.status}. Only draft or scheduled posts can be edited (metadata, producer, and generation_context may still be updated).`)
  }

  let metadataResult: Record<string, unknown> | null =
    'metadata' in post ? (post.metadata ?? null) : null
  let producerResult: string | null = post.producer ?? null
  let generationResult: Record<string, unknown> | null = post.generation_context ?? null
  let editableRow: PostRow | null = null

  // Editable fields first: if the claim race 409s, metadata/producer must not have been applied yet.
  if (parsed.hasEditableFields) {
    const { data: updated, error } = await supabaseAdmin()
      .from('gaveho_social_posts')
      .update(parsed.updates)
      .eq('id', postId)
      .in('status', ['draft', 'scheduled'])
      .select(SELECT_NO_META)
      .maybeSingle<PostRow>()

    if (error) {
      console.error('[agent-social] PATCH post error:', error)
      return err(500, 'Could not update post.')
    }

    const mutation = interpretAtomicMutation(updated, 'edit')
    if (!mutation.ok) return err(mutation.status, mutation.error)
    editableRow = mutation.row
  }

  try {
    if (parsed.metadata) {
      if (parsed.metadata.kind === 'clear') {
        await clearSocialPostMetadata(postId)
        metadataResult = null
      } else {
        metadataResult = await patchSocialPostMetadata(
          postId,
          parsed.metadata.value,
          parsed.metadata.kind === 'replace',
        )
      }
    }
    if (parsed.producer.kind !== 'absent' || parsed.generationContext.kind !== 'absent') {
      const patched = await patchSocialPostProducerContext(postId, {
        ...(parsed.producer.kind !== 'absent'
          ? { producer: parsed.producer.kind === 'clear' ? null : parsed.producer.value }
          : {}),
        ...(parsed.generationContext.kind !== 'absent'
          ? {
              generation_context:
                parsed.generationContext.kind === 'clear' ? null : parsed.generationContext.value,
            }
          : {}),
      })
      producerResult = patched.producer
      generationResult = patched.generation_context
    }
  } catch (e) {
    if (e instanceof PostError) return err(e.status, e.message)
    console.error('[agent-social] PATCH metadata error:', e)
    return err(500, 'Could not update metadata.')
  }

  const reloaded = await getPost(postId)
  const row = reloaded.ok && reloaded.post ? reloaded.post : (editableRow ?? post)
  const agentKeyName = await lookupAgentKeyName(row.agent_key_id ?? post.agent_key_id ?? null)
  return NextResponse.json(
    {
      ...postResponse(
        {
          ...row,
          metadata: metadataResult,
          producer: producerResult,
          generation_context: generationResult,
          agent_key_id: row.agent_key_id ?? post.agent_key_id ?? null,
        },
        agentKeyName,
      ),
      metadata: metadataResult,
    },
    { headers: noStoreHeaders },
  )
}

// DELETE /api/agent/social/posts/{id} - Delete a draft or scheduled post
export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  const scope = await requireAgentApi(request)
  if (scope instanceof NextResponse) return scope

  const { id: postId } = await context.params
  if (!isValidAgentPostId(postId)) return err(422, 'Invalid post id.')

  const loaded = await getPost(postId)
  if (!loaded.ok) return err(500, 'Could not load post.')

  const access = agentPostAccessError(scope, loaded.post)
  if (access) return err(access.status, access.error)
  const post = loaded.post!

  if (!canMutateAgentPostStatus(post.status)) {
    return err(409, `Cannot delete a post that is ${post.status}. Only draft or scheduled posts can be deleted.`)
  }

  // Atomically delete only if still in draft or scheduled (race with publisher claim).
  // Select deleted id so a 0-row race returns 409 instead of a false success.
  const { data: deleted, error: deleteError } = await supabaseAdmin()
    .from('gaveho_social_posts')
    .delete()
    .eq('id', postId)
    .in('status', ['draft', 'scheduled'])
    .select('id')
    .maybeSingle<{ id: string }>()

  if (deleteError) {
    console.error('[agent-social] DELETE post error:', deleteError)
    return err(500, 'Could not delete post.')
  }

  const mutation = interpretAtomicMutation(deleted, 'delete')
  if (!mutation.ok) return err(mutation.status, mutation.error)

  // Orphan agent/ uploads are cleaned by /api/internal/social-agent-cleanup (hourly).
  return NextResponse.json({ deleted: true }, { status: 200, headers: noStoreHeaders })
}
