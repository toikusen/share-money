import { FlowSection } from '@/components/balance/FlowSection'
import { RateWarning } from '@/components/balance/RateWarning'
import type { RecipientAccount } from '@/components/balance/RecipientAccountNote'
import { RecordSettlementButton } from '@/components/balance/RecordSettlementButton'
import { actionClass, waitFirstText, type PersonOf } from '@/components/balance/SettlementCards'
import { CalculationSection, PaymentHistorySection } from '@/components/balance/SettlementDetails'
import { SettlementResult, waitingFor } from '@/components/balance/SettlementResult'
import { approxForeign, usableRate } from '@/lib/utils/currency'
import type { SettlementRow, SettlementView } from '@/lib/utils/settlement-view'
import type { Trip } from '@/types/database'

type Props = {
  trip: Pick<Trip, 'id' | 'foreign_currency' | 'exchange_rate'>
  view: SettlementView
  meId: string
  /** Ids of all members, in the order of joining */
  everyone: string[]
  personOf: PersonOf
  rateMissing: boolean
  /** Bank accounts by user id. The iPhone app neither gets nor mentions them */
  accountOf?: Map<string, RecipientAccount>
  /** Only to look at: nothing can be recorded or confirmed, and this is said next to what I have to pay */
  readOnly?: string
}

/** Everything about the settlement of one ledger. The same on the website and in the iPhone app. */
export function BalanceBody({ trip, view, meId, everyone, personOf, rateMissing, accountOf, readOnly }: Props) {
  // 純 TWD 帳本沒有匯率;用 1 數學上等價(金額本來就是 TWD)
  const exchangeRate = usableRate(trip.exchange_rate)
  const estimate = (amountTWD: number) =>
    trip.foreign_currency ? approxForeign(amountTWD, trip.foreign_currency, exchangeRate) : null

  const canRecord = (row: SettlementRow) =>
    row.remainingTWD > 0 && (row.from === meId || personOf(row.from).guest)

  const recordButton = (row: SettlementRow) => {
    if (!canRecord(row)) return null
    const from = personOf(row.from)
    const to = personOf(row.to)
    return (
      <RecordSettlementButton
        tripId={trip.id}
        currentUserId={meId}
        toUserId={to.id}
        toName={to.name}
        {...(from.self ? {} : { fromUserId: from.id, fromName: from.name })}
        suggestedTWD={row.remainingTWD}
        foreignCurrency={trip.foreign_currency}
        exchangeRate={exchangeRate}
        recipientAccount={from.self ? accountOf?.get(to.id) ?? null : null}
        autoApproved={from.guest || to.guest}
        waitFirst={waitFirstText(row, personOf)}
        className={actionClass}
      />
    )
  }

  const readOnlyNote = (row: SettlementRow) =>
    row.from === meId && row.remainingTWD > 0 ? <p className="text-[1.0625rem] font-semibold text-amber-800 text-pretty">{readOnly}</p> : null

  const iAmAskedToPay = view.mine.some(r => r.from === meId && canRecord(r))
  const waitFirst = waitingFor(view, meId).length > 0

  return (
    <>
      {rateMissing && <RateWarning />}

      <SettlementResult view={view} meId={meId} everyone={everyone} personOf={personOf} estimate={estimate}
        action={readOnly ? readOnlyNote : recordButton} confirm={readOnly ? <></> : undefined} />

      {iAmAskedToPay && !waitFirst && !readOnly && (
        <p className="pt-3.5 text-center text-base text-ink-2 text-pretty">請先自行付款，這裡只做記錄。</p>
      )}

      {/* My own single transfer is all there is to say then, and it is above */}
      {(view.others.length > 0 || view.mine.length > 1) && (
        <FlowSection rows={[...view.mine, ...view.others]} everyone={view.breakdowns.map(b => b.userId)} meId={meId} personOf={personOf} />
      )}

      {(view.status !== 'empty' || view.payments.length > 0) && (
        <div className="mt-6">
          <CalculationSection
            breakdowns={view.breakdowns}
            payments={view.payments}
            totalSpendTWD={view.totalSpendTWD}
            personOf={personOf}
            foreignCurrency={trip.foreign_currency}
            exchangeRate={exchangeRate}
          />
          <PaymentHistorySection payments={view.payments} personOf={personOf} />
        </div>
      )}
    </>
  )
}
