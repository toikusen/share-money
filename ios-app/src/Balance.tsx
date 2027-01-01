import { BalanceBody } from '@/components/balance/BalanceBody'
import type { AppLedger } from '@/lib/app-ledger'
import { personIn } from './people'

/** 結算: what I pay and get, recording it, and how it was worked out. */
export function Balance({ data }: { data: AppLedger }) {
  const { me, trip, members, rateMissing, settlement } = data
  return (
    <main className="mx-auto max-w-lg px-5 pt-3 pb-[max(2rem,env(safe-area-inset-bottom))] text-ink">
      {settlement
        ? <BalanceBody trip={trip} view={settlement.view} meId={me} everyone={members.map(m => m.id)} personOf={personIn(data)} rateMissing={rateMissing} />
        : <p role="alert" className="py-16 text-center text-base text-ink-2 text-pretty">現在算不出結算，這不代表已經結清。請先不要付款，晚點再看。</p>}
    </main>
  )
}
