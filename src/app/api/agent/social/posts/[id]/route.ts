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
  patchSocialPostMetadata,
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
}

const SELECT_WITH_META =
  'id,account_id,status,caption,media_urls,media_type,cover_url,scheduled_at,metadata'
const SELECT_NO_META = 'id,account_id,status,caption,media_urls,media_type,cover_url,scheduled_at'

async function getPost(postId: string): Promise<{ ok: true; post: PostRow | null } | { ok: false }> {
  try {
    let { data, error } = await supabaseAdmin()
      .from('gaveho_social_posts')
      .select(SELECT_WITH_META)
      .eq('id', postId)
      .maybeSingle<PostRow>()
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

function postResponse(row: PostRow) {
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
  }
}

// PATCH /api/agent/social/posts/{id}
// Editable fields (caption/scheduled_at/status): draft|scheduled only.
// metadata: any status (incl. published/publishing/failed). Metadata-only patches
// do not require draft/scheduled and are independent of publisher claim races.
// Combined patches: editable update first, then metadata (409 claim race → metadata not applied).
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

  // Non-editable statuses: only metadata may be patched.
  if (parsed.hasEditableFields && !canMutateAgentPostStatus(post.status)) {
    return err(409, `Cannot edit a post that is ${post.status}. Only draft or scheduled posts can be edited (metadata may still be updated).`)
  }

  let metadataResult: Record<string, unknown> | null =
    'metadata' in post ? (post.metadata ?? null) : null
  let editableRow: PostRow | null = null

  // Editable fields first: if the claim race 409s, metadata must not have been applied yet.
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
  } catch (e) {
    if (e instanceof PostError) return err(e.status, e.message)
    console.error('[agent-social] PATCH metadata error:', e)
    return err(500, 'Could not update metadata.')
  }

  if (!parsed.hasEditableFields) {
    // Reload after metadata-only patch so response fields stay current.
    const reloaded = await getPost(postId)
    if (!reloaded.ok || !reloaded.post) {
      return NextResponse.json(
        { ...postResponse(post), metadata: metadataResult },
        { headers: noStoreHeaders },
      )
    }
    return NextResponse.json(
      { ...postResponse(reloaded.post), metadata: metadataResult },
      { headers: noStoreHeaders },
    )
  }

  const row = editableRow!
  return NextResponse.json(
    { ...postResponse({ ...row, metadata: metadataResult }), metadata: metadataResult },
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
