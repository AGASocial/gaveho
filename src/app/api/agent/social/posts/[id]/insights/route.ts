import { NextResponse } from 'next/server'
import { noStoreHeaders } from '@/lib/admin/auth'
import { requireAgentApi, scopeAllows } from '@/lib/social/agent-auth'
import { supabaseAdmin } from '@/lib/supabase'
import { getInstagramInsights } from '@/lib/social/instagram-insights'

export const dynamic = 'force-dynamic'

const err = (status: number, error: string) => NextResponse.json({ error }, { status, headers: noStoreHeaders })

type PostRow = {
  id: string
  account_id: string
  status: string
  platform: string
  media_type: string
  published_media_id: string | null
}

async function getPost(postId: string): Promise<PostRow | null> {
  const { data, error } = await supabaseAdmin()
    .from('gaveho_social_posts')
    .select('id,account_id,status,platform,media_type,published_media_id')
    .eq('id', postId)
    .maybeSingle<PostRow>()
  if (error) throw error
  return data
}

// GET /api/agent/social/posts/{id}/insights - Fetch Instagram insights for a published post
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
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

  // Only published posts have insights
  if (post.status !== 'published') {
    return err(422, 'Insights are only available for published posts.')
  }

  if (!post.published_media_id) {
    return err(422, 'Post does not have a published media ID.')
  }

  // Only Instagram posts have insights (TikTok would need separate implementation)
  if (post.platform !== 'instagram') {
    return err(422, `Insights are not available for ${post.platform} posts.`)
  }

  try {
    const insights = await getInstagramInsights(post.account_id, post.published_media_id, post.media_type)
    return NextResponse.json(insights, { headers: noStoreHeaders })
  } catch (error) {
    if (error instanceof Error) {
      // Handle specific Meta API errors gracefully
      if (error.message.includes('Meta API error 200')) {
        return err(403, 'Instagram API access is restricted. This may be due to missing permissions (instagram_manage_insights) or Meta API restrictions. Please check your app configuration and permissions in the Meta App Dashboard.')
      }
      if (error.message.includes('instagram_manage_insights')) {
        return err(403, 'Missing instagram_manage_insights permission. Please ensure your Instagram app has the required insights permission.')
      }
      if (error.message.includes('OAuthException')) {
        return err(403, 'Instagram API authorization error. The access token may be invalid or lack the required permissions.')
      }
      return err(500, error.message)
    }
    return err(500, 'Could not fetch insights.')
  }
}
