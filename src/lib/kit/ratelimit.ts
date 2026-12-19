import { Ratelimit } from '@upstash/ratelimit'
import { Redis } from '@upstash/redis'

/** /api/kit/lead and /api/kit/checkout: 10 requests per IP per 15 minutes. */
export const KIT_WRITE_LIMIT = 10
/** /api/kit/download: 30 requests per IP per 15 minutes. */
export const KIT_DOWNLOAD_LIMIT = 30
export const KIT_RATE_WINDOW = '15 m' as const
export const KIT_RATE_WINDOW_MS = 15 * 60 * 1000

const UPSTASH_UNAVAILABLE_MSG = 'Rate limiting temporarily unavailable. Please try again later.'

type LimitClient = {
  limit: (key: string) => Promise<{ success: boolean; limit: number; remaining: number; reset: number }>
}

export type KitRateLimitKind = 'write' | 'download'

export type KitRateLimitResult =
  | { ok: true; headers?: Record<string, string> }
  | { ok: false; status: 429 | 503; error: string; headers?: Record<string, string> }

let upstashConfigured = !!(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN)
let writeRatelimit: LimitClient | null = null
let downloadRatelimit: LimitClient | null = null

try {
  if (upstashConfigured) {
    const redis = new Redis({
      url: process.env.UPSTASH_REDIS_REST_URL!,
      token: process.env.UPSTASH_REDIS_REST_TOKEN!,
    })
    writeRatelimit = new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(KIT_WRITE_LIMIT, KIT_RATE_WINDOW),
      analytics: true,
      prefix: 'ratelimit:kit-write',
    })
    downloadRatelimit = new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(KIT_DOWNLOAD_LIMIT, KIT_RATE_WINDOW),
      analytics: true,
      prefix: 'ratelimit:kit-download',
    })
  }
} catch (err) {
  console.warn('[kit] Upstash rate limiting init failed:', err)
  writeRatelimit = null
  downloadRatelimit = null
}

const memoryBuckets = new Map<string, number[]>()

function limitFor(kind: KitRateLimitKind): number {
  return kind === 'download' ? KIT_DOWNLOAD_LIMIT : KIT_WRITE_LIMIT
}

function rateHeaders(limit: number, remaining: number, reset: number): Record<string, string> {
  return {
    'X-RateLimit-Limit': String(limit),
    'X-RateLimit-Remaining': String(remaining),
    'X-RateLimit-Reset': String(reset),
  }
}

function memoryKey(kind: KitRateLimitKind, ip: string): string {
  return `${kind}:${ip}`
}

/** Sliding-window limiter used when Upstash is absent. Exported for tests. */
export function checkMemoryKitRateLimit(
  kind: KitRateLimitKind,
  ip: string,
  now = Date.now(),
): KitRateLimitResult {
  const limit = limitFor(kind)
  const key = memoryKey(kind, ip)
  const windowStart = now - KIT_RATE_WINDOW_MS
  let stamps = (memoryBuckets.get(key) ?? []).filter((t) => t > windowStart)
  if (stamps.length >= limit) {
    const oldest = stamps[0] ?? now
    const reset = oldest + KIT_RATE_WINDOW_MS
    const headers = {
      ...rateHeaders(limit, 0, reset),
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
  const reset = (stamps[0] ?? now) + KIT_RATE_WINDOW_MS
  return {
    ok: true,
    headers: rateHeaders(limit, Math.max(0, limit - stamps.length), reset),
  }
}

export function resetMemoryKitRateLimit() {
  memoryBuckets.clear()
}

/**
 * Test-only: control Upstash configuration / client.
 * - `configured: false` → in-memory fallback
 * - `configured: true` + client → use client; runtime errors fail closed (503)
 * - `configured: true` + client null → 503 (init failure)
 */
export function setKitRatelimitForTests(opts: {
  configured: boolean
  writeClient?: LimitClient | null
  downloadClient?: LimitClient | null
} | null) {
  if (!opts) {
    upstashConfigured = false
    writeRatelimit = null
    downloadRatelimit = null
    return
  }
  upstashConfigured = opts.configured
  if (!opts.configured) {
    writeRatelimit = null
    downloadRatelimit = null
    return
  }
  writeRatelimit = opts.writeClient ?? null
  downloadRatelimit = opts.downloadClient ?? null
}

function failClosed503(): KitRateLimitResult {
  return { ok: false, status: 503, error: UPSTASH_UNAVAILABLE_MSG }
}

function clientFor(kind: KitRateLimitKind): LimitClient | null {
  return kind === 'download' ? downloadRatelimit : writeRatelimit
}

export function kitClientIp(request: Request): string {
  return (
    request.headers.get('x-vercel-forwarded-for')?.split(',')[0]?.trim() ||
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    request.headers.get('x-real-ip')?.trim() ||
    'unknown'
  )
}

/** Rate-limit by client IP. Upstash when configured; in-memory only if Upstash is not configured. */
export async function checkKitRateLimit(kind: KitRateLimitKind, ip: string): Promise<KitRateLimitResult> {
  if (!upstashConfigured) return checkMemoryKitRateLimit(kind, ip)
  const ratelimit = clientFor(kind)
  if (!ratelimit) return failClosed503()
  try {
    const { success, limit, remaining, reset } = await ratelimit.limit(ip)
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
    console.warn('[kit] Upstash rate limit failed; failing closed:', err)
    return failClosed503()
  }
}
