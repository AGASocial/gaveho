import { NextResponse } from 'next/server'
import { noStoreHeaders } from '@/lib/admin/auth'
import { requireAgentApi, scopeAllows } from '@/lib/social/agent-auth'
import { supabaseAdmin } from '@/lib/supabase'
import { removeAgentOriginals } from '@/lib/social/media'
import { socialMediaPrefix } from '@/lib/social/store'
import { MAX_CAPTION } from '@/lib/social/validation'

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
}

async function getPost(postId: string): Promise<PostRow | null> {
  const { data, error } = await supabaseAdmin()
    .from('gaveho_social_posts')
    .select('id,account_id,status,caption,media_urls,media_type,cover_url,scheduled_at')
    .eq('id', postId)
    .maybeSingle<PostRow>()
  if (error) throw error
  return data
}

// PATCH /api/agent/social/posts/{id} - Edit a scheduled post
export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  const scope = await requireAgentApi(request)
  if (scope instanceof NextResponse) return scope

  const { id: postId } = await context.params
  if (!postId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(postId)) {
    return err(422, 'Invalid post id.')
  }

  const post = await getPost(postId)
  if (!post) {
    // Check if the post exists at all
    const { data: exists } = await supabaseAdmin()
      .from('gaveho_social_posts')
      .select('id')
      .eq('id', postId)
      .maybeSingle()
    return exists ? err(403, 'This API key is not allowed to access that post.') : err(404, 'Post not found.')
  }

  if (!scopeAllows(scope, post.account_id)) {
    return err(403, 'This API key is not allowed to access that post.')
  }

  // Only allow editing draft or scheduled posts
  if (post.status !== 'draft' && post.status !== 'scheduled') {
    return err(409, `Cannot edit a post that is ${post.status}. Only draft or scheduled posts can be edited.`)
  }

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  if (!body || typeof body !== 'object') return err(400, 'Body must be JSON.')

  const updates: Record<string, unknown> = {}
  
  // Handle caption update
  if ('caption' in body) {
    if (typeof body.caption !== 'string') return err(422, 'caption must be a string.')
    const caption = body.caption.trim()
    if (caption.length > MAX_CAPTION) {
      return err(422, `Caption must be ≤ ${MAX_CAPTION} characters.`)
    }
    updates.caption = caption
  }

  // Handle scheduled_at update
  if ('scheduled_at' in body) {
    if (body.scheduled_at === null) {
      // Moving back to draft
      updates.scheduled_at = null
      updates.status = 'draft'
    } else {
      if (typeof body.scheduled_at !== 'string') {
        return err(422, 'scheduled_at must be an ISO 8601 date string or null.')
      }
      const scheduledAt = new Date(body.scheduled_at)
      if (Number.isNaN(scheduledAt.getTime())) {
        return err(422, 'scheduled_at must be a valid ISO 8601 date string.')
      }
      if (scheduledAt.getTime() < Date.now() + 60_000) {
        return err(422, 'scheduled_at must be at least 1 minute in the future.')
      }
      updates.scheduled_at = scheduledAt.toISOString()
      if (post.status === 'draft') {
        updates.status = 'scheduled'
      }
    }
  }

  // Handle status change to draft (pausing)
  if ('status' in body) {
    if (body.status !== 'draft' && body.status !== 'scheduled') {
      return err(422, 'status can only be changed to draft or scheduled.')
    }
    if (body.status === 'draft') {
      updates.status = 'draft'
      updates.scheduled_at = null
    } else if (body.status === 'scheduled') {
      if (!post.scheduled_at && !('scheduled_at' in body)) {
        return err(422, 'Cannot change status to scheduled without a scheduled_at time.')
      }
      updates.status = 'scheduled'
    }
  }

  if (Object.keys(updates).length === 0) {
    return err(422, 'No valid fields to update.')
  }

  // Atomically update only if still in draft or scheduled state
  // This prevents race conditions with the scheduler
  const { data: updated, error } = await supabaseAdmin()
    .from('gaveho_social_posts')
    .update(updates)
    .eq('id', postId)
    .in('status', ['draft', 'scheduled'])
    .select('id,account_id,status,caption,scheduled_at,media_urls,media_type,cover_url')
    .maybeSingle<PostRow>()

  if (error) {
    console.error('[agent-social] PATCH post error:', error)
    return err(500, 'Could not update post.')
  }

  if (!updated) {
    return err(409, 'Post is no longer editable (may have been picked up by the scheduler).')
  }

  return NextResponse.json({
    id: updated.id,
    account_id: updated.account_id,
    status: updated.status,
    caption: updated.caption,
    scheduled_at: updated.scheduled_at,
    media_urls: updated.media_urls,
    media_type: updated.media_type,
    ...(updated.media_type === 'reel' ? { cover_url: updated.cover_url } : {}),
  }, { headers: noStoreHeaders })
}

// DELETE /api/agent/social/posts/{id} - Delete a draft or scheduled post
export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  const scope = await requireAgentApi(request)
  if (scope instanceof NextResponse) return scope

  const { id: postId } = await context.params
  if (!postId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(postId)) {
    return err(422, 'Invalid post id.')
  }

  const post = await getPost(postId)
  if (!post) {
    const { data: exists } = await supabaseAdmin()
      .from('gaveho_social_posts')
      .select('id')
      .eq('id', postId)
      .maybeSingle()
    return exists ? err(403, 'This API key is not allowed to access that post.') : err(404, 'Post not found.')
  }

  if (!scopeAllows(scope, post.account_id)) {
    return err(403, 'This API key is not allowed to access that post.')
  }

  // Only allow deleting draft or scheduled posts
  if (post.status !== 'draft' && post.status !== 'scheduled') {
    return err(409, `Cannot delete a post that is ${post.status}. Only draft or scheduled posts can be deleted.`)
  }

  // Check if media is used by other posts before cleanup
  const mediaToCleanup: string[] = []
  const prefix = socialMediaPrefix()
  
  for (const mediaUrl of post.media_urls) {
    if (mediaUrl.startsWith(prefix) && mediaUrl.includes('/agent/')) {
      // Check if this media is used by any other post
      const { count } = await supabaseAdmin()
        .from('gaveho_social_posts')
        .select('id', { count: 'exact', head: true })
        .neq('id', postId)
        .contains('media_urls', [mediaUrl])
      
      if (count === 0) {
        mediaToCleanup.push(mediaUrl)
      }
    }
  }

  // Check cover_url for reels
  if (post.cover_url && post.cover_url.startsWith(prefix) && post.cover_url.includes('/agent/')) {
    const { count } = await supabaseAdmin()
      .from('gaveho_social_posts')
      .select('id', { count: 'exact', head: true })
      .neq('id', postId)
      .eq('cover_url', post.cover_url)
    
    if (count === 0) {
      mediaToCleanup.push(post.cover_url)
    }
  }

  // Atomically delete only if still in draft or scheduled state
  const { error: deleteError } = await supabaseAdmin()
    .from('gaveho_social_posts')
    .delete()
    .eq('id', postId)
    .in('status', ['draft', 'scheduled'])

  if (deleteError) {
    console.error('[agent-social] DELETE post error:', deleteError)
    return err(500, 'Could not delete post.')
  }

  // Clean up media files if safe to do so
  if (mediaToCleanup.length > 0) {
    await removeAgentOriginals(mediaToCleanup).catch((e) => {
      console.error('[agent-social] Media cleanup failed:', e)
      // Don't fail the delete if cleanup fails
    })
  }

  return NextResponse.json({ deleted: true }, { status: 200, headers: noStoreHeaders })
}
