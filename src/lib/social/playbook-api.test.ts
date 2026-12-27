import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { NextResponse } from 'next/server'
import { requireAgentApi } from './agent-auth'
import type { AgentScope } from './agent-keys'
import {
  handleAdminPlaybookGet,
  handleAdminPlaybookPut,
  handleAgentPlaybookGet,
  handleAgentPlaybookPut,
  type AdminPlaybookDeps,
  type AgentPlaybookDeps,
} from './playbook-api'
import {
  PLAYBOOK_PROMPT_MAX_BYTES,
  PLAYBOOK_STORAGE_UNAVAILABLE,
  PlaybookStoreError,
  parsePlaybookPrompt,
  parsePlaybookWriteBody,
  setPlaybookStoreForTests,
  slugifyUpdatedBy,
  type PlaybookWriteInput,
  type SocialPlaybookHistoryRow,
  type SocialPlaybookRow,
} from './playbook'

const ACCOUNT_A = {
  id: '11111111-1111-4111-8111-111111111111',
  platform: 'instagram',
  is_active: true,
  username: 'gaveho_ai',
  label: 'GAVEHO',
}
const ACCOUNT_B = {
  id: '22222222-2222-4222-8222-222222222222',
  platform: 'tiktok',
  is_active: true,
  username: 'gaveho.ai',
  label: 'GAVEHO TikTok',
}

afterEach(() => {
  setPlaybookStoreForTests(null)
})

function unauthorized() {
  return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
}

function scope(partial: Partial<AgentScope> = {}): AgentScope {
  return {
    keyId: partial.keyId === undefined ? 'key-1' : partial.keyId,
    accountIds: partial.accountIds === undefined ? [ACCOUNT_A.id] : partial.accountIds,
    permissions: partial.permissions ?? [],
  }
}

class MemoryPlaybookStore {
  rows = new Map<string, SocialPlaybookRow>()
  history: Array<SocialPlaybookHistoryRow & { account_id: string; playbook_id: string }> = []
  failUnavailable = false

  seed(row: SocialPlaybookRow) {
    this.rows.set(row.account_id, row)
    this.history.push({
      account_id: row.account_id,
      playbook_id: row.id,
      version: row.version,
      created_at: row.updated_at,
      updated_by: row.updated_by,
      change_summary: row.change_summary,
      prompt_markdown: row.prompt_markdown,
    })
  }

  async getByAccountId(accountId: string) {
    if (this.failUnavailable) throw new PlaybookStoreError(503, PLAYBOOK_STORAGE_UNAVAILABLE)
    return this.rows.get(accountId) ?? null
  }

  async listHistory(accountId: string, limit = 10) {
    if (this.failUnavailable) throw new PlaybookStoreError(503, PLAYBOOK_STORAGE_UNAVAILABLE)
    return this.history
      .filter((h) => h.account_id === accountId)
      .sort((a, b) => b.version - a.version)
      .slice(0, limit)
      .map(({ version, created_at, updated_by, change_summary, prompt_markdown }) => ({
        version,
        created_at,
        updated_by,
        change_summary,
        prompt_markdown,
      }))
  }

  async upsert(accountId: string, input: PlaybookWriteInput) {
    if (this.failUnavailable) throw new PlaybookStoreError(503, PLAYBOOK_STORAGE_UNAVAILABLE)
    const now = '2026-12-27T08:00:00.000Z'
    const existing = this.rows.get(accountId)
    const row: SocialPlaybookRow = existing
      ? {
          ...existing,
          prompt_markdown: input.prompt_markdown,
          version: existing.version + 1,
          source_stats: input.source_stats,
          change_summary: input.change_summary,
          updated_by: input.updated_by,
          updated_at: now,
        }
      : {
          id: '33333333-3333-4333-8333-333333333333',
          account_id: accountId,
          prompt_markdown: input.prompt_markdown,
          version: 1,
          source_stats: input.source_stats,
          change_summary: input.change_summary,
          updated_by: input.updated_by,
          created_at: now,
          updated_at: now,
        }
    this.rows.set(accountId, row)
    this.history.push({
      account_id: accountId,
      playbook_id: row.id,
      version: row.version,
      created_at: now,
      updated_by: row.updated_by,
      change_summary: row.change_summary,
      prompt_markdown: row.prompt_markdown,
    })
    return row
  }
}

function findAccount(ref: string) {
  const value = ref.trim().replace(/^@/, '')
  if (value === ACCOUNT_A.id || value === ACCOUNT_A.username) return Promise.resolve(ACCOUNT_A)
  if (value === ACCOUNT_B.id || value === ACCOUNT_B.username) return Promise.resolve(ACCOUNT_B)
  return Promise.resolve(null)
}

function agentDeps(
  store: MemoryPlaybookStore,
  overrides: Partial<AgentPlaybookDeps> = {},
): AgentPlaybookDeps {
  return {
    requireAgentApi: async () => scope(),
    findAccount,
    getPlaybook: (id) => store.getByAccountId(id),
    upsertPlaybook: (id, input) => store.upsert(id, input),
    lookupKeyName: async () => 'Claude Reels',
    ...overrides,
  }
}

function adminDeps(
  store: MemoryPlaybookStore,
  overrides: Partial<AdminPlaybookDeps> = {},
): AdminPlaybookDeps {
  return {
    requireAdminApi: async () => ({ id: 'admin-1', email: 'g@example.com', displayName: 'Gabriel' }),
    findAccount,
    getPlaybook: (id) => store.getByAccountId(id),
    listHistory: (id) => store.listHistory(id),
    upsertPlaybook: (id, input) => store.upsert(id, input),
    ...overrides,
  }
}

function seededStore() {
  const store = new MemoryPlaybookStore()
  store.seed({
    id: '33333333-3333-4333-8333-333333333333',
    account_id: ACCOUNT_A.id,
    prompt_markdown: '# Playbook v1\nNostalgia 90s.',
    version: 1,
    source_stats: { cutoff: '2026-12-26' },
    change_summary: 'Versión inicial',
    updated_by: 'seed',
    created_at: '2026-12-26T18:00:00.000Z',
    updated_at: '2026-12-26T18:00:00.000Z',
  })
  return store
}

const agentGet = (qs: string, headers?: Record<string, string>) =>
  new Request(`https://www.gaveho.com/api/agent/social/playbook${qs}`, { headers })

const agentPut = (qs: string, body: unknown, headers?: Record<string, string>) =>
  new Request(`https://www.gaveho.com/api/agent/social/playbook${qs}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })

test('parsePlaybookPrompt rejects empty and oversized UTF-8 bodies', () => {
  assert.equal(parsePlaybookPrompt('').ok, false)
  assert.equal(parsePlaybookPrompt('   ').ok, false)
  assert.equal(parsePlaybookPrompt(null).ok, false)
  const tooBig = 'x'.repeat(PLAYBOOK_PROMPT_MAX_BYTES + 1)
  const oversized = parsePlaybookPrompt(tooBig)
  assert.equal(oversized.ok, false)
  if (!oversized.ok) assert.equal(oversized.status, 422)
  const ok = parsePlaybookPrompt('# hola')
  assert.equal(ok.ok, true)
})

test('slugifyUpdatedBy never returns a raw API key', () => {
  assert.equal(slugifyUpdatedBy('Claude Reels'), 'claude-reels')
  assert.equal(slugifyUpdatedBy(null), 'agent')
  assert.equal(slugifyUpdatedBy(''), 'agent')
})

test('agent GET 401 when Authorization is missing (real requireAgentApi)', async () => {
  const res = await handleAgentPlaybookGet(agentGet('?account=gaveho_ai'), {
    ...agentDeps(seededStore()),
    requireAgentApi,
  })
  assert.equal(res.status, 401)
})

test('agent GET 401 when requireAgentApi rejects an invalid key', async () => {
  const res = await handleAgentPlaybookGet(
    agentGet('?account=gaveho_ai', { authorization: 'Bearer gsk_invalid' }),
    agentDeps(seededStore(), { requireAgentApi: async () => unauthorized() }),
  )
  assert.equal(res.status, 401)
})

test('agent PUT 401 when auth is missing', async () => {
  const res = await handleAgentPlaybookPut(
    agentPut('?account=gaveho_ai', { prompt_markdown: '# x' }),
    agentDeps(seededStore(), { requireAgentApi: async () => unauthorized() }),
  )
  assert.equal(res.status, 401)
})

test('agent GET 403 when the key cannot access the account', async () => {
  const res = await handleAgentPlaybookGet(
    agentGet('?account=gaveho_ai'),
    agentDeps(seededStore(), { requireAgentApi: async () => scope({ accountIds: [ACCOUNT_B.id] }) }),
  )
  assert.equal(res.status, 403)
  const json = (await res.json()) as { error: string }
  assert.match(json.error, /not allowed/)
})

test('agent GET 404 for unknown account', async () => {
  const res = await handleAgentPlaybookGet(agentGet('?account=no-such-account'), agentDeps(seededStore()))
  assert.equal(res.status, 404)
  const json = (await res.json()) as { error: string }
  assert.match(json.error, /Account not found/)
})

test('agent GET 404 when the account has no playbook', async () => {
  const res = await handleAgentPlaybookGet(
    agentGet('?account=gaveho.ai'),
    agentDeps(seededStore(), { requireAgentApi: async () => scope({ accountIds: [ACCOUNT_B.id] }) }),
  )
  assert.equal(res.status, 404)
  const json = (await res.json()) as { error: string }
  assert.match(json.error, /No playbook/)
})

test('agent GET JSON returns the live playbook fields', async () => {
  const res = await handleAgentPlaybookGet(agentGet('?account=gaveho_ai'), agentDeps(seededStore()))
  assert.equal(res.status, 200)
  assert.match(res.headers.get('Cache-Control') ?? '', /no-store/)
  const json = (await res.json()) as Record<string, unknown>
  assert.equal(json.account_id, ACCOUNT_A.id)
  assert.equal(json.username, 'gaveho_ai')
  assert.equal(json.platform, 'instagram')
  assert.equal(json.version, 1)
  assert.equal(json.updated_by, 'seed')
  assert.equal(json.change_summary, 'Versión inicial')
  assert.equal(json.prompt_markdown, '# Playbook v1\nNostalgia 90s.')
  assert.deepEqual(json.source_stats, { cutoff: '2026-12-26' })
})

test('agent GET format=markdown returns markdown body and playbook headers', async () => {
  const res = await handleAgentPlaybookGet(
    agentGet('?account=@gaveho_ai&format=markdown'),
    agentDeps(seededStore()),
  )
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('Content-Type'), 'text/markdown; charset=utf-8')
  assert.equal(res.headers.get('X-Playbook-Version'), '1')
  assert.equal(res.headers.get('X-Playbook-Updated-At'), '2026-12-26T18:00:00.000Z')
  assert.match(res.headers.get('Cache-Control') ?? '', /no-store/)
  assert.equal(await res.text(), '# Playbook v1\nNostalgia 90s.')
})

test('agent PUT increments version, snapshots history, and defaults updated_by from the key name', async () => {
  const store = seededStore()
  const res = await handleAgentPlaybookPut(
    agentPut('?account=gaveho_ai', {
      prompt_markdown: '# Playbook v2\nNuevo gancho.',
      change_summary: 'Ajuste de gancho',
    }),
    agentDeps(store),
  )
  assert.equal(res.status, 200)
  const json = (await res.json()) as Record<string, unknown>
  assert.equal(json.version, 2)
  assert.equal(json.updated_by, 'claude-reels')
  assert.equal(json.prompt_markdown, '# Playbook v2\nNuevo gancho.')
  const history = await store.listHistory(ACCOUNT_A.id)
  assert.equal(history.length, 2)
  assert.equal(history[0]?.version, 2)
  assert.equal(history[0]?.prompt_markdown, '# Playbook v2\nNuevo gancho.')
  assert.equal(history[1]?.version, 1)
})

test('agent PUT 422 on empty prompt', async () => {
  const res = await handleAgentPlaybookPut(
    agentPut('?account=gaveho_ai', { prompt_markdown: '   ' }),
    agentDeps(seededStore()),
  )
  assert.equal(res.status, 422)
})

test('agent PUT 422 when prompt exceeds 50 KB UTF-8', async () => {
  const res = await handleAgentPlaybookPut(
    agentPut('?account=gaveho_ai', { prompt_markdown: 'á'.repeat(PLAYBOOK_PROMPT_MAX_BYTES) }),
    agentDeps(seededStore()),
  )
  assert.equal(res.status, 422)
  const json = (await res.json()) as { error: string }
  assert.match(json.error, /51200/)
})

test('agent PUT 403 when the key is not allowed for that account', async () => {
  const res = await handleAgentPlaybookPut(
    agentPut('?account=gaveho_ai', { prompt_markdown: '# x' }),
    agentDeps(seededStore(), { requireAgentApi: async () => scope({ accountIds: [ACCOUNT_B.id] }) }),
  )
  assert.equal(res.status, 403)
})

test('agent GET 503 when playbook storage is missing', async () => {
  const store = seededStore()
  store.failUnavailable = true
  const res = await handleAgentPlaybookGet(agentGet('?account=gaveho_ai'), agentDeps(store))
  assert.equal(res.status, 503)
  const json = (await res.json()) as { error: string }
  assert.equal(json.error, PLAYBOOK_STORAGE_UNAVAILABLE)
})

test('admin GET 401 when unauthorized', async () => {
  const res = await handleAdminPlaybookGet(
    new Request('https://www.gaveho.com/api/admin/social/playbook?account=gaveho_ai'),
    adminDeps(seededStore(), { requireAdminApi: async () => unauthorized() }),
  )
  assert.equal(res.status, 401)
})

test('admin GET returns playbook plus last history versions', async () => {
  const res = await handleAdminPlaybookGet(
    new Request('https://www.gaveho.com/api/admin/social/playbook?account=gaveho_ai'),
    adminDeps(seededStore()),
  )
  assert.equal(res.status, 200)
  const json = (await res.json()) as {
    playbook: { version: number } | null
    history: Array<{ version: number; prompt_markdown: string }>
  }
  assert.equal(json.playbook?.version, 1)
  assert.equal(json.history.length, 1)
  assert.equal(json.history[0]?.prompt_markdown, '# Playbook v1\nNostalgia 90s.')
})

test('admin GET returns playbook null when none exists yet', async () => {
  const res = await handleAdminPlaybookGet(
    new Request('https://www.gaveho.com/api/admin/social/playbook?account=gaveho.ai'),
    adminDeps(seededStore()),
  )
  assert.equal(res.status, 200)
  const json = (await res.json()) as { playbook: unknown; history: unknown[] }
  assert.equal(json.playbook, null)
  assert.deepEqual(json.history, [])
})

test('admin PUT defaults updated_by to admin and creates v1', async () => {
  const store = seededStore()
  const res = await handleAdminPlaybookPut(
    new Request('https://www.gaveho.com/api/admin/social/playbook?account=gaveho.ai', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt_markdown: '# TikTok v1', change_summary: 'Primera versión' }),
    }),
    adminDeps(store),
  )
  assert.equal(res.status, 200)
  const json = (await res.json()) as { playbook: { version: number; updated_by: string } }
  assert.equal(json.playbook.version, 1)
  assert.equal(json.playbook.updated_by, 'admin')
})

test('admin PUT 401 when unauthorized', async () => {
  const res = await handleAdminPlaybookPut(
    new Request('https://www.gaveho.com/api/admin/social/playbook?account=gaveho_ai', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt_markdown: '# x' }),
    }),
    adminDeps(seededStore(), { requireAdminApi: async () => unauthorized() }),
  )
  assert.equal(res.status, 401)
})

test('parsePlaybookWriteBody rejects invalid updated_by', () => {
  const r = parsePlaybookWriteBody({ prompt_markdown: '# ok', updated_by: 'Not A Slug!' }, 'agent')
  assert.equal(r.ok, false)
})
