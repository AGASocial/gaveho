import { NextResponse } from 'next/server'
import { noStoreHeaders, requireAdminApi, type ActiveAdmin } from '@/lib/admin/auth'
import { findAccount } from './accounts'
import { requireAgentApi, scopeAllows } from './agent-auth'
import type { AgentScope } from './agent-keys'
import { lookupAgentKeyName } from './posts'
import {
  getSocialPlaybook,
  listSocialPlaybookHistory,
  parsePlaybookWriteBody,
  playbookJson,
  PlaybookStoreError,
  slugifyUpdatedBy,
  upsertSocialPlaybook,
  type PlaybookWriteInput,
  type SocialPlaybookHistoryRow,
  type SocialPlaybookRow,
} from './playbook'

type PublicAccount = NonNullable<Awaited<ReturnType<typeof findAccount>>>

const err = (status: number, error: string) =>
  NextResponse.json({ error }, { status, headers: noStoreHeaders })

export type AgentPlaybookDeps = {
  requireAgentApi: (request: Request) => Promise<AgentScope | NextResponse>
  findAccount: (ref: string) => Promise<PublicAccount | null>
  getPlaybook: (accountId: string) => Promise<SocialPlaybookRow | null>
  upsertPlaybook: (accountId: string, input: PlaybookWriteInput) => Promise<SocialPlaybookRow>
  lookupKeyName: (id: string | null) => Promise<string | null>
}

export type AdminPlaybookDeps = {
  requireAdminApi: () => Promise<ActiveAdmin | NextResponse>
  findAccount: (ref: string) => Promise<PublicAccount | null>
  getPlaybook: (accountId: string) => Promise<SocialPlaybookRow | null>
  listHistory: (accountId: string) => Promise<SocialPlaybookHistoryRow[]>
  upsertPlaybook: (accountId: string, input: PlaybookWriteInput) => Promise<SocialPlaybookRow>
}

const defaultAgentDeps: AgentPlaybookDeps = {
  requireAgentApi,
  findAccount,
  getPlaybook: getSocialPlaybook,
  upsertPlaybook: upsertSocialPlaybook,
  lookupKeyName: lookupAgentKeyName,
}

const defaultAdminDeps: AdminPlaybookDeps = {
  requireAdminApi,
  findAccount,
  getPlaybook: getSocialPlaybook,
  listHistory: listSocialPlaybookHistory,
  upsertPlaybook: upsertSocialPlaybook,
}

function accountRefFrom(request: Request, body?: Record<string, unknown> | null): string | null {
  const query = new URL(request.url).searchParams.get('account')?.trim() ?? ''
  if (query) return query
  if (body && typeof body.account === 'string' && body.account.trim()) return body.account.trim()
  return null
}

function storeErrorResponse(e: unknown) {
  if (e instanceof PlaybookStoreError) return err(e.status, e.message)
  console.error('[playbook-api]', e instanceof Error ? e.message : e)
  return err(500, 'Could not load playbook.')
}

async function resolveAllowedAccount(
  ref: string | null,
  allowed: (accountId: string) => boolean,
  find: (ref: string) => Promise<PublicAccount | null>,
): Promise<PublicAccount | NextResponse> {
  if (!ref) return err(422, 'account is required (username or id).')
  const account = await find(ref)
  if (!account) return err(404, 'Account not found.')
  if (!allowed(account.id)) return err(403, 'This API key is not allowed to access that account.')
  return account
}

export async function handleAgentPlaybookGet(
  request: Request,
  deps: AgentPlaybookDeps = defaultAgentDeps,
): Promise<NextResponse> {
  const scope = await deps.requireAgentApi(request)
  if (scope instanceof NextResponse) return scope
  const params = new URL(request.url).searchParams
  const format = (params.get('format') ?? 'json').trim().toLowerCase()
  if (format !== 'json' && format !== 'markdown') {
    return err(422, 'format must be json or markdown.')
  }
  const resolved = await resolveAllowedAccount(
    accountRefFrom(request),
    (id) => scopeAllows(scope, id),
    deps.findAccount,
  )
  if (resolved instanceof NextResponse) return resolved
  try {
    const row = await deps.getPlaybook(resolved.id)
    if (!row) return err(404, 'No playbook found for this account.')
    if (format === 'markdown') {
      return new NextResponse(row.prompt_markdown, {
        status: 200,
        headers: {
          ...noStoreHeaders,
          'Content-Type': 'text/markdown; charset=utf-8',
          'X-Playbook-Version': String(row.version),
          'X-Playbook-Updated-At': row.updated_at,
        },
      })
    }
    return NextResponse.json(playbookJson(resolved, row), { headers: noStoreHeaders })
  } catch (e) {
    return storeErrorResponse(e)
  }
}

export async function handleAgentPlaybookPut(
  request: Request,
  deps: AgentPlaybookDeps = defaultAgentDeps,
): Promise<NextResponse> {
  const scope = await deps.requireAgentApi(request)
  if (scope instanceof NextResponse) return scope
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  if (!body || typeof body !== 'object' || Array.isArray(body)) return err(400, 'Body must be JSON.')
  const resolved = await resolveAllowedAccount(
    accountRefFrom(request, body),
    (id) => scopeAllows(scope, id),
    deps.findAccount,
  )
  if (resolved instanceof NextResponse) return resolved
  const keyName = scope.keyId ? await deps.lookupKeyName(scope.keyId) : null
  const fallback = slugifyUpdatedBy(keyName, 'agent')
  const parsed = parsePlaybookWriteBody(body, fallback, { rejectReservedUpdatedBy: true })
  if (!parsed.ok) return err(parsed.status, parsed.error)
  try {
    const row = await deps.upsertPlaybook(resolved.id, parsed.value)
    return NextResponse.json(playbookJson(resolved, row), { headers: noStoreHeaders })
  } catch (e) {
    return storeErrorResponse(e)
  }
}

export async function handleAdminPlaybookGet(
  request: Request,
  deps: AdminPlaybookDeps = defaultAdminDeps,
): Promise<NextResponse> {
  const guard = await deps.requireAdminApi()
  if (guard instanceof NextResponse) return guard
  const resolved = await resolveAllowedAccount(accountRefFrom(request), () => true, deps.findAccount)
  if (resolved instanceof NextResponse) return resolved
  try {
    const [row, history] = await Promise.all([
      deps.getPlaybook(resolved.id),
      deps.listHistory(resolved.id),
    ])
    return NextResponse.json(
      {
        playbook: row ? playbookJson(resolved, row) : null,
        history,
      },
      { headers: noStoreHeaders },
    )
  } catch (e) {
    return storeErrorResponse(e)
  }
}

export async function handleAdminPlaybookPut(
  request: Request,
  deps: AdminPlaybookDeps = defaultAdminDeps,
): Promise<NextResponse> {
  const guard = await deps.requireAdminApi()
  if (guard instanceof NextResponse) return guard
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  if (!body || typeof body !== 'object' || Array.isArray(body)) return err(400, 'Body must be JSON.')
  const resolved = await resolveAllowedAccount(accountRefFrom(request, body), () => true, deps.findAccount)
  if (resolved instanceof NextResponse) return resolved
  const parsed = parsePlaybookWriteBody({ ...body, updated_by: 'admin' }, 'admin')
  if (!parsed.ok) return err(parsed.status, parsed.error)
  parsed.value.updated_by = 'admin'
  try {
    const row = await deps.upsertPlaybook(resolved.id, parsed.value)
    return NextResponse.json({ playbook: playbookJson(resolved, row) }, { headers: noStoreHeaders })
  } catch (e) {
    return storeErrorResponse(e)
  }
}
