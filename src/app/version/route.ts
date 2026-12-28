import { APP_VERSION } from '@/lib/app-update'

// Answered by the deployed code itself, so it always changes together with the
// pages. A file in public/ would need its own cache rules.
export const dynamic = 'force-dynamic'

export function GET() {
  return Response.json({ version: APP_VERSION }, { headers: { 'cache-control': 'no-store' } })
}
