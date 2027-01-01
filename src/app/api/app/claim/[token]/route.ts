import { answerApp, appReply, preflight } from '@/lib/app-api'
import { loadAppClaim } from '@/lib/app-ledger'

export const dynamic = 'force-dynamic'
export const OPTIONS = preflight('GET', 'authorization')

/** What the link of one offline member leads to. For the app only: without a token it is refused, whatever cookies there are. */
export const GET = (request: Request, { params }: { params: Promise<{ token: string }> }): Promise<Response> =>
  answerApp(request, async () => {
    const link = await loadAppClaim((await params).token)
    return link ? appReply(link) : appReply({ error: '這條專屬連結已經用過、過期或被重新產生，請向帳本建立者或管理者要新的連結。' }, 404)
  })
