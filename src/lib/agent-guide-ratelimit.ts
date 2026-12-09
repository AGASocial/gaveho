import { Ratelimit } from '@upstash/ratelimit'
import { Redis } from '@upstash/redis'
import type { AgentScope } from '@/lib/social/agent-keys'

/** Guide route: 60 requests per key per rolling hour (separate prefix from blog). */
export const AGENT_GUIDE_LIMIT = 60
export const AGENT_GUIDE_WINDOW = '60 m' as const
export const AGENT_GUIDE_WINDOW_MS = 60 * 60 * 1000

const UPSTASH_UNAVAILABLE_MSG = 'Rate limiting temporarily unavailable. Please try again later.'

type LimitClient = {
  limit: (key: string) => Promise<{ success: boolean; limit: number; remaining: number; reset: number }>
}

let upstashConfigured = !!(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN)
let ratelimit: LimitClient | null = null

try {
  if (upstashConfigured) {
    ratelimit = new Ratelimit({
      redis: new Redis({
        url: process.env.UPSTASH_REDIS_REST_URL!,
        token: process.env.UPSTASH_REDIS_REST_TOKEN!,
      }),
      limiter: Ratelimit.slidingWindow(AGENT_GUIDE_LIMIT, AGENT_GUIDE_WINDOW),
      analytics: true,
      prefix: 'ratelimit:agent-guide',
    })
  }
} catch (err) {
  console.warn('[agent/guide] Upstash rate limiting init failed:', err)
  ratelimit = null
}

const memoryBuckets = new Map<string, number[]>()

export type AgentGuideRateLimitResult =
  | { ok: true; headers?: Record<string, string> }
  | { ok: false; status: 429 | 503; error: string; headers?: Record<string, string> }

function rateHeaders(limit: number, remaining: number, reset: number): Record<string, string> {
  return {
    'X-RateLimit-Limit': String(limit),
    'X-RateLimit-Remaining': String(remaining),
    'X-RateLimit-Reset': String(reset),
  }
}

export function checkMemoryAgentGuideRateLimit(key: string, now = Date.now()): AgentGuideRateLimitResult {
  const windowStart = now - AGENT_GUIDE_WINDOW_MS
  let stamps = (memoryBuckets.get(key) ?? []).filter((t) => t > windowStart)
  if (stamps.length >= AGENT_GUIDE_LIMIT) {
    const oldest = stamps[0] ?? now
    const reset = oldest + AGENT_GUIDE_WINDOW_MS
    const headers = {
      ...rateHeaders(AGENT_GUIDE_LIMIT, 0, reset),
      'Retry-After': String(Math.max(1, Math.ceil((reset - now) / 1000))),
    }
    memoryBuckets.set(key, stamps)
    return {
      ok: false,
      status: 429,
      error: 'Rate limit exceeded. Please try again later.',
      headers,
    }
  }
  stamps = [...stamps, now]
  memoryBuckets.set(key, stamps)
  const reset = (stamps[0] ?? now) + AGENT_GUIDE_WINDOW_MS
  return {
    ok: true,
    headers: rateHeaders(AGENT_GUIDE_LIMIT, Math.max(0, AGENT_GUIDE_LIMIT - stamps.length), reset),
  }
}

export function resetMemoryAgentGuideRateLimit() {
  memoryBuckets.clear()
}

export function setAgentGuideRatelimitForTests(opts: {
  configured: boolean
  client?: LimitClient | null
} | null) {
  if (!opts) {
    upstashConfigured = false
    ratelimit = null
    return
  }
  upstashConfigured = opts.configured
  ratelimit = opts.configured ? (opts.client ?? null) : null
}

function rateLimitKey(scope: AgentScope): string {
  return scope.keyId ?? 'legacy-social-env'
}

function failClosed503(): AgentGuideRateLimitResult {
  return { ok: false, status: 503, error: UPSTASH_UNAVAILABLE_MSG }
}

/** Rate-limit guide reads by agent key id. Distinct Upstash prefix from blog. */
export async function checkAgentGuideRateLimit(scope: AgentScope): Promise<AgentGuideRateLimitResult> {
  const key = rateLimitKey(scope)
  if (!upstashConfigured) return checkMemoryAgentGuideRateLimit(key)
  if (!ratelimit) return failClosed503()
  try {
    const { success, limit, remaining, reset } = await ratelimit.limit(key)
    const headers = rateHeaders(limit, remaining, reset)
    if (!success) {
      return {
        ok: false,
        status: 429,
        error: 'Rate limit exceeded. Please try again later.',
        headers: { ...headers, 'Retry-After': String(Math.max(1, Math.ceil((reset - Date.now()) / 1000))) },
      }
    }
    return { ok: true, headers }
  } catch (err) {
    console.warn('[agent/guide] Upstash rate limit failed; failing closed:', err)
    return failClosed503()
  }
}
