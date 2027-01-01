import { PendingSettlementList } from '@/components/review/PendingSettlementList'
import type { AppReview } from '@/lib/app-ledger'

export function Review({ data }: { data: AppReview }) {
  return (
    <main className="mx-auto max-w-lg px-5 pt-4 pb-[max(2rem,env(safe-area-inset-bottom))]">
      <PendingSettlementList settlements={data.settlements} />
    </main>
  )
}
