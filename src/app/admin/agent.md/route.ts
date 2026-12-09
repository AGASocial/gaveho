import { handleAgentGuideGet } from '@/lib/agent-guide'

export const dynamic = 'force-dynamic'

/**
 * GET /admin/agent.md — unified agent API guide (Markdown).
 *
 * Key-only: requires `Authorization: Bearer gsk_…` (any valid non-revoked agent key).
 * Admin session cookies alone do NOT grant access. Lives outside `(dashboard)` so the
 * admin login redirect in that layout never runs for this path.
 */
export async function GET(request: Request) {
  return handleAgentGuideGet(request)
}
