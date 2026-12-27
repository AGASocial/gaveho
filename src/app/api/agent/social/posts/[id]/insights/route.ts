import { NextResponse } from 'next/server'
import { noStoreHeaders } from '@/lib/admin/auth'
import { requireAgentApi } from '@/lib/social/agent-auth'
import { agentPostAccessError, isValidAgentPostId } from '@/lib/social/agent-post-edit'
import { getInstagramInsights, mapInsightsError } from '@/lib/social/instagram-insights'
import { lookupAgentKeyName } from '@/lib/social/posts'
import { isUndefinedColumnError } from '@/lib/supabase-errors'
import { supabaseAdmin } from '@/lib/supabase'

export const dynamic = 'force-dynamic'

const err = (status: number, error: string) => NextResponse.json({ error }, { status, headers: noStoreHeaders })

type PostRow = {
  id: string
  account_id: string
  status: string
  platform: string
  media_type: string
  published_media_id: string | null
  metadata?: Record<string, unknown> | null
  producer?: string | null
  agent_key_id?: string | null
  generation_context?: Record<string, unknown> | null
}

async function getPost(postId: string): Promise<{ ok: true; post: PostRow | null } | { ok: false }> {
  try {
    let { data, error } = await supabaseAdmin()
      .from('gaveho_social_posts')
      .select('id,account_id,status,platform,media_type,published_media_id,metadata,producer,agent_key_id,generation_context')
      .eq('id', postId)
      .maybeSingle<PostRow>()
    if (error && isUndefinedColumnError(error)) {
      ;({ data, error } = await supabaseAdmin()
        .from('gaveho_social_posts')
        .select('id,account_id,status,platform,media_type,published_media_id,metadata')
        .eq('id', postId)
        .maybeSingle<PostRow>())
    }
    if (error && isUndefinedColumnError(error)) {
      ;({ data, error } = await supabaseAdmin()
        .from('gaveho_social_posts')
        .select('id,account_id,status,platform,media_type,published_media_id')
        .eq('id', postId)
        .maybeSingle<PostRow>())
    }
    if (error) {
      console.error('[agent-social] insights getPost error:', error)
      return { ok: false }
    }
    return { ok: true, post: data }
  } catch (e) {
    console.error('[agent-social] insights getPost error:', e)
    return { ok: false }
  }
}

// GET /api/agent/social/posts/{id}/insights - Fetch Instagram insights for a published post
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const scope = await requireAgentApi(request)
  if (scope instanceof NextResponse) return scope

  const { id: postId } = await context.params
  if (!isValidAgentPostId(postId)) return err(422, 'Invalid post id.')

  const loaded = await getPost(postId)
  if (!loaded.ok) return err(500, 'Could not load post.')

  const access = agentPostAccessError(scope, loaded.post)
  if (access) return err(access.status, access.error)
  const post = loaded.post!

  if (post.status !== 'published') {
    return err(422, 'Insights are only available for published posts.')
  }

  if (!post.published_media_id) {
    return err(422, 'Post does not have a published media ID.')
  }

  if (post.platform !== 'instagram') {
    return err(422, `Insights are not available for ${post.platform} posts.`)
  }

  const metadata = 'metadata' in post ? (post.metadata ?? null) : null
  const producer = post.producer ?? null
  const agentKeyId = post.agent_key_id ?? null
  const generationContext = post.generation_context ?? null
  const agentKeyName = await lookupAgentKeyName(agentKeyId)

  try {
    const insights = await getInstagramInsights(post.account_id, post.published_media_id, post.media_type)
    return NextResponse.json(
      {
        ...insights,
        metadata,
        producer,
        agent_key_id: agentKeyId,
        agent_key_name: agentKeyName,
        generation_context: generationContext,
      },
      { headers: noStoreHeaders },
    )
  } catch (error) {
    const mapped = mapInsightsError(error)
    return err(mapped.status, mapped.error)
  }
}
