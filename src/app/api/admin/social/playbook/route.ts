import { handleAdminPlaybookGet, handleAdminPlaybookPut } from '@/lib/social/playbook-api'

export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  return handleAdminPlaybookGet(request)
}

export async function PUT(request: Request) {
  return handleAdminPlaybookPut(request)
}
