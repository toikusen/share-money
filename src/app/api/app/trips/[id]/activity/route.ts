import { answerApp, appReply, LEDGER_GONE, preflight } from '@/lib/app-api'
import { loadAppActivity } from '@/lib/app-ledger'

export const dynamic = 'force-dynamic'
export const OPTIONS = preflight('GET', 'authorization')

/** What was done in one ledger, for the app only: without a token it is refused, whatever cookies there are. */
export const GET = (request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> =>
  answerApp(request, async () => {
    const activity = await loadAppActivity((await params).id)
    return activity ? appReply(activity) : appReply({ error: LEDGER_GONE }, 404)
  })
