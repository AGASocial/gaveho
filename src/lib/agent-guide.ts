import { NextResponse } from 'next/server'
import { noStoreHeaders } from '@/lib/admin/auth'
import { checkAgentGuideRateLimit, type AgentGuideRateLimitResult } from '@/lib/agent-guide-ratelimit'
import { AGENT_GUIDE_MARKDOWN } from '@/generated/agent-guide'
import { requireAgentApi } from '@/lib/social/agent-auth'
import type { AgentScope } from '@/lib/social/agent-keys'

/**
 * Key-only access: a valid agent API Bearer key is required.
 * An admin session cookie alone must NOT grant access to this guide.
 */
export const AGENT_GUIDE_KEY_ONLY_COMMENT =
  'Key-only: admin session cookies do not authorize GET /admin/agent.md; Bearer agent API key required.'

const SUCCESS_HEADERS_BASE = {
  'Content-Type': 'text/markdown; charset=utf-8',
  'Cache-Control': 'private, no-store',
  'X-Robots-Tag': 'noindex',
} as const

const unauthorizedHeaders = {
  'Cache-Control': 'private, no-store',
  'X-Robots-Tag': 'noindex',
  'WWW-Authenticate': 'Bearer',
} as const

/** Minimal 401 — no JSON shape, no hint about guide contents. */
export function unauthorizedAgentGuide(): NextResponse {
  return new NextResponse('Unauthorized', { status: 401, headers: unauthorizedHeaders })
}

export type AgentGuideDeps = {
  requireAgentApi: (request: Request) => Promise<AgentScope | NextResponse>
  checkRateLimit: (scope: AgentScope) => Promise<AgentGuideRateLimitResult>
  markdown: string
}

const defaultDeps = (): AgentGuideDeps => ({
  requireAgentApi,
  checkRateLimit: checkAgentGuideRateLimit,
  markdown: AGENT_GUIDE_MARKDOWN,
})

/**
 * GET /admin/agent.md — serve the unified agent guide.
 * Auth: any valid non-revoked agent key (any scope). No permission check.
 * Does not consult admin session cookies (key-only).
 */
export async function handleAgentGuideGet(
  request: Request,
  deps: AgentGuideDeps = defaultDeps(),
): Promise<NextResponse> {
  const scope = await deps.requireAgentApi(request)
  if (scope instanceof NextResponse) {
    // Map auth failures to a minimal body; do not leak requireAgentApi JSON/details.
    if (scope.status === 401 || scope.status === 403) return unauthorizedAgentGuide()
    if (scope.status >= 500) {
      return new NextResponse('Error', {
        status: 500,
        headers: { 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex' },
      })
    }
    return unauthorizedAgentGuide()
  }

  const limit = await deps.checkRateLimit(scope)
  if (!limit.ok) {
    return new NextResponse(limit.error, {
      status: limit.status,
      headers: { ...noStoreHeaders, 'X-Robots-Tag': 'noindex', ...limit.headers },
    })
  }

  return new NextResponse(deps.markdown, {
    status: 200,
    headers: { ...SUCCESS_HEADERS_BASE, ...limit.headers },
  })
}
