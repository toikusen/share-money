import { answerApp, appReply, preflight } from '@/lib/app-api'
import { loadAppTrips } from '@/lib/app-ledger'

export const dynamic = 'force-dynamic'
export const OPTIONS = preflight('GET', 'authorization')

/** My ledgers, for the app only: without a token it is refused, whatever cookies there are. */
export const GET = (request: Request): Promise<Response> =>
  answerApp(request, async () => appReply(await loadAppTrips()))
