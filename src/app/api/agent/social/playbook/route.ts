import { handleAgentPlaybookGet, handleAgentPlaybookPut } from '@/lib/social/playbook-api'

export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  return handleAgentPlaybookGet(request)
}

export async function PUT(request: Request) {
  return handleAgentPlaybookPut(request)
}
