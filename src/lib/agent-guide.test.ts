import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { NextResponse } from 'next/server'
import {
  AGENT_GUIDE_KEY_ONLY_COMMENT,
  handleAgentGuideGet,
  unauthorizedAgentGuide,
  type AgentGuideDeps,
} from './agent-guide'
import {
  checkMemoryAgentGuideRateLimit,
  resetMemoryAgentGuideRateLimit,
  setAgentGuideRatelimitForTests,
  AGENT_GUIDE_LIMIT,
} from './agent-guide-ratelimit'
import type { AgentScope } from '@/lib/social/agent-keys'
import { buildAgentGuideMarkdown, resolveIncludes, sanitizeForPublicGuide } from '../../scripts/build-agent-guide'

afterEach(() => {
  resetMemoryAgentGuideRateLimit()
  setAgentGuideRatelimitForTests(null)
})

const SAMPLE_MARKDOWN = `# GAVEHO agent guide

## Quick start

curl with Bearer.

## What each scope allows

| Capability | Allows |
| --- | --- |
| social | posts |
| blog:write | publish |

# GAVEHO agent social API

Social posts and uploads.

# GAVEHO agent blog API

Blog create and publish.
`

function scope(partial: Partial<AgentScope> = {}): AgentScope {
  return {
    keyId: partial.keyId ?? 'key-test',
    accountIds: partial.accountIds ?? [],
    permissions: partial.permissions ?? [],
  }
}

function deps(overrides: Partial<AgentGuideDeps> = {}): AgentGuideDeps {
  return {
    requireAgentApi: async () => scope({ permissions: [] }),
    checkRateLimit: async () => ({ ok: true, headers: { 'X-RateLimit-Limit': '60', 'X-RateLimit-Remaining': '59' } }),
    markdown: SAMPLE_MARKDOWN,
    ...overrides,
  }
}

const req = (headers?: Record<string, string>) =>
  new Request('https://www.gaveho.com/admin/agent.md', { headers })

test('401 without key', async () => {
  const res = await handleAgentGuideGet(
    req(),
    deps({
      requireAgentApi: async () => NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    }),
  )
  assert.equal(res.status, 401)
  assert.equal(await res.text(), 'Unauthorized')
  assert.match(res.headers.get('Cache-Control') ?? '', /no-store/)
  assert.ok(!res.headers.get('Content-Type')?.includes('markdown'))
})

test('401 with bad/unknown key', async () => {
  const res = await handleAgentGuideGet(
    req({ authorization: 'Bearer gsk_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }),
    deps({
      requireAgentApi: async () => unauthorizedAgentGuide(),
    }),
  )
  assert.equal(res.status, 401)
  assert.equal(await res.text(), 'Unauthorized')
})

test('401 with revoked key', async () => {
  const res = await handleAgentGuideGet(
    req({ authorization: 'Bearer gsk_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB' }),
    deps({
      // requireAgentApi treats revoked like unknown → 401
      requireAgentApi: async () => NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    }),
  )
  assert.equal(res.status, 401)
  assert.equal(await res.text(), 'Unauthorized')
})

test('200 with valid social-only key: markdown + private/no-store + X-Robots-Tag', async () => {
  const res = await handleAgentGuideGet(
    req({ authorization: 'Bearer gsk_CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC' }),
    deps({
      requireAgentApi: async () => scope({ permissions: [], accountIds: ['acct'] }),
    }),
  )
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('Content-Type'), 'text/markdown; charset=utf-8')
  assert.match(res.headers.get('Cache-Control') ?? '', /private/)
  assert.match(res.headers.get('Cache-Control') ?? '', /no-store/)
  assert.match(res.headers.get('X-Robots-Tag') ?? '', /noindex/)
  const body = await res.text()
  assert.match(body, /Quick start/i)
  assert.match(body, /scope allows/i)
  assert.match(body, /agent social API/i)
  assert.match(body, /agent blog API/i)
})

test('200 with valid blog-only key', async () => {
  const res = await handleAgentGuideGet(
    req({ authorization: 'Bearer gsk_DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD' }),
    deps({
      requireAgentApi: async () => scope({ permissions: ['blog:write'], accountIds: [] }),
    }),
  )
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('Content-Type'), 'text/markdown; charset=utf-8')
})

test('admin session cookie alone (no bearer) → 401', async () => {
  const res = await handleAgentGuideGet(
    req({ cookie: 'sb-access-token=fake; sb-refresh-token=fake' }),
    deps({
      // Real behavior: no Authorization → requireAgentApi 401; cookie is ignored.
      requireAgentApi: async (request) => {
        const auth = request.headers.get('authorization')
        if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
        return scope()
      },
    }),
  )
  assert.equal(res.status, 401)
  assert.equal(await res.text(), 'Unauthorized')
  assert.match(AGENT_GUIDE_KEY_ONLY_COMMENT, /Key-only/i)
})

test('429 when guide rate limit exceeded includes Retry-After', async () => {
  setAgentGuideRatelimitForTests({ configured: false })
  resetMemoryAgentGuideRateLimit()
  const key = 'guide-rl-key'
  const t0 = Date.parse('2026-12-09T12:00:00Z')
  for (let i = 0; i < AGENT_GUIDE_LIMIT; i++) {
    assert.equal(checkMemoryAgentGuideRateLimit(key, t0 + i).ok, true)
  }
  const blocked = checkMemoryAgentGuideRateLimit(key, t0 + AGENT_GUIDE_LIMIT)
  assert.equal(blocked.ok, false)
  if (!blocked.ok) {
    assert.equal(blocked.status, 429)
    assert.ok(blocked.headers?.['Retry-After'])
  }

  const res = await handleAgentGuideGet(
    req({ authorization: 'Bearer gsk_EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE' }),
    deps({
      requireAgentApi: async () => scope({ keyId: key }),
      checkRateLimit: async () => blocked,
    }),
  )
  assert.equal(res.status, 429)
  assert.ok(res.headers.get('Retry-After'))
  assert.match(res.headers.get('Cache-Control') ?? '', /no-store/)
})

test('built guide has no internal identifiers / secrets', () => {
  const docsDir = path.join(process.cwd(), 'docs')
  const guide = readFileSync(path.join(docsDir, 'agent-guide.md'), 'utf8')
  const social = readFileSync(path.join(docsDir, 'agent-social-api.md'), 'utf8')
  const blog = readFileSync(path.join(docsDir, 'agent-blog-api.md'), 'utf8')
  const md = buildAgentGuideMarkdown(guide, (name) => {
    if (name === 'agent-social-api.md') return social
    if (name === 'agent-blog-api.md') return blog
    throw new Error(`unexpected include: ${name}`)
  })

  assert.match(md, /Quick start/i)
  assert.match(md, /What each scope allows/i)
  assert.match(md, /GAVEHO agent social API/)
  assert.match(md, /GAVEHO agent blog API/)
  assert.match(md, /key-only/i)

  // No UUID account-id shapes in the served guide.
  assert.equal(/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/i.test(md), false)
  // No Supabase project hosts.
  assert.equal(/\.supabase\.co\b/i.test(md), false)
  // No full gsk_ tokens (43 char secret); format description "gsk_" alone is ok.
  assert.equal(/\bgsk_[A-Za-z0-9_-]{43}\b/.test(md), false)
  // No owner-local secret paths.
  assert.equal(/~\/\.config\/gaveho\//.test(md), false)
  // No env var VALUES that look like secrets (real gsk_ tokens or long hex).
  assert.equal(/export\s+\w+=["']gsk_[A-Za-z0-9_-]{20,}["']/.test(md), false)
  assert.equal(/export\s+\w+=["'][0-9a-f]{32,}["']/i.test(md), false)
})

test('sanitize strips supabase hosts and local key paths', () => {
  const dirty = [
    'See https://abcdefgh.supabase.co/storage/v1/object/x',
    'export GAVEHO_KEY="$(cat ~/.config/gaveho/social-agent-key)"',
    'keep this line',
  ].join('\n')
  const clean = sanitizeForPublicGuide(dirty)
  assert.equal(/\.supabase\.co/.test(clean), false)
  assert.equal(/~\/\.config\/gaveho/.test(clean), false)
  assert.match(clean, /keep this line/)
  assert.match(clean, /storage-host/)
})

test('resolveIncludes supports whole-file and heading includes', () => {
  const docs: Record<string, string> = {
    'a.md': '# A\n\n## One\n\nalpha\n\n## Two\n\nbeta\n',
    'b.md': '# B\n\nfull\n',
  }
  const out = resolveIncludes(
    'intro\n<!-- include: a.md#One -->\n<!-- include: b.md -->\n',
    (name) => docs[name]!,
  )
  assert.match(out, /## One/)
  assert.match(out, /alpha/)
  assert.equal(/## Two/.test(out), false)
  assert.match(out, /# B/)
  assert.match(out, /full/)
})
