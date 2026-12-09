import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { NextResponse } from 'next/server'
import {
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
import { requireAgentApi } from '@/lib/social/agent-auth'
import type { AgentScope } from '@/lib/social/agent-keys'
import { AGENT_GUIDE_MARKDOWN } from '@/generated/agent-guide'
import {
  buildAgentGuideMarkdown,
  excludeHeadingBlocks,
  resolveIncludes,
  sanitizeForPublicGuide,
} from '../../scripts/build-agent-guide.mjs'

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

function readDocs() {
  const docsDir = path.join(process.cwd(), 'docs')
  return {
    guide: readFileSync(path.join(docsDir, 'agent-guide.md'), 'utf8'),
    social: readFileSync(path.join(docsDir, 'agent-social-api.md'), 'utf8'),
    blog: readFileSync(path.join(docsDir, 'agent-blog-api.md'), 'utf8'),
  }
}

function buildFromDocs() {
  const { guide, social, blog } = readDocs()
  return buildAgentGuideMarkdown(guide, (name) => {
    if (name === 'agent-social-api.md') return social
    if (name === 'agent-blog-api.md') return blog
    throw new Error(`unexpected include: ${name}`)
  })
}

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

test('admin session cookie alone (no Authorization) → 401 via real requireAgentApi', async () => {
  // Exercises the real auth path: bearerToken(null) → 401; Cookie is ignored (no DB).
  const res = await handleAgentGuideGet(
    req({ cookie: 'sb-access-token=fake; sb-refresh-token=fake' }),
    deps({ requireAgentApi }),
  )
  assert.equal(res.status, 401)
  assert.equal(await res.text(), 'Unauthorized')
  assert.match(res.headers.get('Cache-Control') ?? '', /no-store/)
  assert.ok(!res.headers.get('Content-Type')?.includes('markdown'))
})

test('defaultDeps use real requireAgentApi (cookie-only → 401, no deps override)', async () => {
  const res = await handleAgentGuideGet(
    req({ cookie: 'sb-access-token=fake; sb-refresh-token=fake' }),
  )
  assert.equal(res.status, 401)
  assert.equal(await res.text(), 'Unauthorized')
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
  const md = buildFromDocs()

  assert.match(md, /Quick start/i)
  assert.match(md, /What each scope allows/i)
  assert.match(md, /GAVEHO agent social API/)
  assert.match(md, /GAVEHO agent blog API/)
  assert.match(md, /key-only/i)
  assert.match(md, /60 requests \/ key \/ hour/i)
  assert.match(md, /in-memory/i)
  assert.equal(/rate limiting is skipped/i.test(md), false)
  assert.equal(/Database migration/i.test(md), false)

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
  // Schema / storage recon must not leak to any valid key.
  assert.equal(/supabase\/migrations\//i.test(md), false)
  assert.equal(/\bgaveho_posts\b/.test(md), false)
  assert.equal(/\bgaveho_social_agent_keys\b/.test(md), false)
  assert.equal(/\bgaveho-social\b/.test(md), false)
  assert.equal(/scopes text\[\]/.test(md), false)
  assert.equal(/\bagent_key_id\b/.test(md), false)
})

test('committed generated agent-guide.ts matches build output', () => {
  const md = buildFromDocs()
  assert.equal(AGENT_GUIDE_MARKDOWN, md)
})

test('/admin/agent.md route lives outside (dashboard)', () => {
  const routePath = path.join(process.cwd(), 'src', 'app', 'admin', 'agent.md', 'route.ts')
  assert.ok(existsSync(routePath), 'expected src/app/admin/agent.md/route.ts')
  assert.equal(routePath.includes(`${path.sep}(dashboard)${path.sep}`), false)
  assert.equal(
    existsSync(path.join(process.cwd(), 'src', 'app', 'admin', '(dashboard)', 'agent.md')),
    false,
  )
  const src = readFileSync(routePath, 'utf8')
  assert.match(src, /handleAgentGuideGet/)
  assert.equal(/getActiveAdmin|requireAdmin|createServerClient/.test(src), false)
})

test('sanitize strips supabase hosts, local key paths, and schema identifiers', () => {
  const dirty = [
    'See https://abcdefgh.supabase.co/storage/v1/object/x',
    'export GAVEHO_KEY="$(cat ~/.config/gaveho/social-agent-key)"',
    'Apply supabase/migrations/20261114020000_gaveho_agent_blog_scopes.sql',
    'table gaveho_posts and gaveho_social_agent_keys',
    'bucket gaveho-social path',
    'adds scopes text[] and agent_key_id',
    'keep this line',
  ].join('\n')
  const clean = sanitizeForPublicGuide(dirty)
  assert.equal(/\.supabase\.co/.test(clean), false)
  assert.equal(/~\/\.config\/gaveho/.test(clean), false)
  assert.equal(/supabase\/migrations\//.test(clean), false)
  assert.equal(/\bgaveho_posts\b/.test(clean), false)
  assert.equal(/\bgaveho_social_agent_keys\b/.test(clean), false)
  assert.equal(/\bgaveho-social\b/.test(clean), false)
  assert.equal(/scopes text\[\]/.test(clean), false)
  assert.equal(/\bagent_key_id\b/.test(clean), false)
  assert.match(clean, /keep this line/)
  assert.match(clean, /storage-host/)
})

test('resolveIncludes supports whole-file, heading, and exclude', () => {
  const docs: Record<string, string> = {
    'a.md': '# A\n\n## One\n\nalpha\n\n## Two\n\nbeta\n\n## Database migration\n\nsecret\n',
    'b.md': '# B\n\nfull\n',
  }
  const read = (name: string) => docs[name]!
  const headingOnly = resolveIncludes('<!-- include: a.md#One -->\n', read)
  assert.match(headingOnly, /## One/)
  assert.match(headingOnly, /alpha/)
  assert.equal(/## Two/.test(headingOnly), false)

  const whole = resolveIncludes('<!-- include: b.md -->\n', read)
  assert.match(whole, /# B/)
  assert.match(whole, /full/)

  const excluded = resolveIncludes(
    '<!-- include: a.md exclude="Database migration" -->\n',
    read,
  )
  assert.match(excluded, /## One/)
  assert.match(excluded, /## Two/)
  assert.equal(/Database migration/.test(excluded), false)
  assert.equal(/secret/.test(excluded), false)
})

test('excludeHeadingBlocks removes named sections', () => {
  const src = '# Top\n\n## Keep\n\nok\n\n## Database migration\n\nhidden\n\n## After\n\ndone\n'
  const out = excludeHeadingBlocks(src, 'Database migration')
  assert.match(out, /## Keep/)
  assert.match(out, /## After/)
  assert.equal(/Database migration/.test(out), false)
  assert.equal(/hidden/.test(out), false)
})

test('resolveIncludes refuses .. and nested paths', () => {
  assert.throws(
    () => resolveIncludes('<!-- include: ../secrets.md -->', () => ''),
    /Refusing include path/,
  )
  assert.throws(
    () => resolveIncludes('<!-- include: sub/nested.md -->', () => ''),
    /basename/,
  )
})

test('include directive with spaces in #heading fragment stays literal (no match)', () => {
  const src = 'before\n<!-- include: a.md#Heading With Spaces -->\nafter\n'
  const out = resolveIncludes(src, () => '# unused\n')
  assert.match(out, /<!-- include: a\.md#Heading With Spaces -->/)
})
