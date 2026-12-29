import { answerApp, appReply, preflight } from '@/lib/app-api'
import { loadAppLedger } from '@/lib/app-ledger'

export const dynamic = 'force-dynamic'
export const OPTIONS = preflight('GET', 'authorization')

/** One ledger with its settlement, for the app only: without a token it is refused, whatever cookies there are. */
export const GET = (request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> =>
  answerApp(request, async () => {
    const ledger = await loadAppLedger((await params).id)
    return ledger ? appReply(ledger) : appReply({ error: '找不到這本帳本，可能已經刪除，或你已經不在裡面。' }, 404)
  })
