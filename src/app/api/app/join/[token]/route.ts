import { answerApp, appReply, preflight } from '@/lib/app-api'
import { loadAppJoin } from '@/lib/app-ledger'

export const dynamic = 'force-dynamic'
export const OPTIONS = preflight('GET', 'authorization')

/** What an invite link leads to. For the app only: without a token it is refused, whatever cookies there are. */
export const GET = (request: Request, { params }: { params: Promise<{ token: string }> }): Promise<Response> =>
  answerApp(request, async () => {
    const link = await loadAppJoin((await params).token)
    return link ? appReply(link) : appReply({ error: '這條邀請連結不存在，請向帳本建立者重新索取。' }, 404)
  })
