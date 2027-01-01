import { answerApp, appReply, LEDGER_GONE, preflight } from '@/lib/app-api'
import { loadAppMembers } from '@/lib/app-ledger'

export const dynamic = 'force-dynamic'
export const OPTIONS = preflight('GET', 'authorization')

/** Who is in a ledger and its invite link, for its members. For the app only: without a token it is refused, whatever cookies there are. */
export const GET = (request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> =>
  answerApp(request, async () => {
    const found = await loadAppMembers((await params).id)
    return found ? appReply(found) : appReply({ error: LEDGER_GONE }, 404)
  })
