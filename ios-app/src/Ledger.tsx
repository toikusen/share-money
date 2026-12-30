import { useState, useSyncExternalStore } from 'react'
import { AddExpenseModal } from '@/components/expenses/AddExpenseModal'
import { ExpenseList } from '@/components/expenses/ExpenseList'
import { FlowSection } from '@/components/balance/FlowSection'
import { CalculationSection, PaymentHistorySection } from '@/components/balance/SettlementDetails'
import { SettlementLineText } from '@/components/balance/SettlementLineText'
import { SettlementResult } from '@/components/balance/SettlementResult'
import { LedgerTypeIcon } from '@/components/trips/LedgerTypeIcon'
import { TripDates } from '@/components/trips/TripDates'
import type { AppLedger } from '@/lib/app-ledger'
import { approxForeign, CURRENCIES, isRate, usableRate } from '@/lib/utils/currency'
import type { ForeignCurrency } from '@/types/database'

const onResize = (changed: () => void) => { window.addEventListener('resize', changed); return () => window.removeEventListener('resize', changed) }
/** The native bar cuts a title off that does not fit between its back button and as much room on the right. */
function cutOff(title: string): boolean {
  const pen = document.createElement('canvas').getContext('2d')
  if (!pen) return false
  pen.font = '600 17px -apple-system, system-ui'
  return pen.measureText(title).width > window.innerWidth - 2 * 72
}

/** One ledger: what I owe, all expenses, and 記一筆. Amounts come from the server as they are. */
export function Ledger({ data }: { data: AppLedger }) {
  const [open, setOpen] = useState(false)
  const { me, trip, members, expenses, photos, rateMissing, settlement } = data
  const currency = trip.foreign_currency as ForeignCurrency | null
  const personOf = (id: string) => {
    const member = members.find(m => m.id === id)
    return { id, name: member?.display_name ?? '未知成員', guest: !!member?.offline_trip_id, self: id === me, photo: photos[id] ?? null }
  }
  const meta = [
    currency && isRate(trip.exchange_rate) ? `1 ${CURRENCIES[currency].label} = NT$${trip.exchange_rate}` : '',
    `${members.length} 人`,
  ].filter(Boolean)
  const longName = useSyncExternalStore(onResize, () => cutOff(trip.name), () => false)
  const view = settlement?.view
  const line = settlement?.line

  return (
    <main className="mx-auto max-w-lg px-[20px] pt-3 pb-[calc(var(--dock-height,0px)+1rem)]">
      {longName && <h1 className="pb-1 text-center text-xl font-bold leading-snug text-balance wrap-anywhere">{trip.name}</h1>}
      <p className="flex flex-wrap items-center justify-center gap-x-3 text-center text-[.9375rem] text-ink-2">
        <LedgerTypeIcon type={trip.type} size={24} />
        {(trip.start_date || trip.end_date) && <span><TripDates start={trip.start_date} end={trip.end_date} withYear /></span>}
        {meta.map(part => <span key={part}>{part}</span>)}
      </p>

      {/* Not <details>: WebKit lays out what is hidden in there with a width of 0, and NT$ stays gone once it opens */}
      <section data-settlement className="mt-2.5">
        <button type="button" onClick={() => setOpen(!open)} aria-expanded={open && !!view} disabled={!view} className="@container block w-full rounded-xl bg-accent/10 text-left">
          <span className="flex min-h-14 items-center gap-2 px-[12px] py-2">
            <SettlementLineText line={line} face={line && personOf(line.person ?? me)} />
            <span className="sr-only">，看結算</span>
            {view && (
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={`size-4 shrink-0 text-accent-deep transition-transform ${open ? 'rotate-180' : ''}`}>
                <path d="M6 9l6 6 6-6" />
              </svg>
            )}
          </span>
        </button>
        {open && view && (
          <div className="pt-3 pb-4">
            <SettlementResult
              view={view}
              meId={me}
              everyone={members.map(m => m.id)}
              personOf={personOf}
              estimate={amount => (currency ? approxForeign(amount, currency, usableRate(trip.exchange_rate)) : null)}
              confirm={<p className="mt-2 text-[1.0625rem] font-semibold text-accent-deep">請到網站確認收款。</p>}
            />
            <p className="pt-3 text-center text-base text-ink-2 text-pretty">付款後，請到網站登記或確認還款。</p>
            {(view.others.length > 0 || view.mine.length > 1) && (
              <FlowSection rows={[...view.mine, ...view.others]} everyone={view.breakdowns.map(b => b.userId)} meId={me} personOf={personOf} />
            )}
            {(view.status !== 'empty' || view.payments.length > 0) && (
              <div className="mt-6">
                <CalculationSection breakdowns={view.breakdowns} payments={view.payments} totalSpendTWD={view.totalSpendTWD} personOf={personOf} foreignCurrency={currency} exchangeRate={usableRate(trip.exchange_rate)} />
                <PaymentHistorySection payments={view.payments} personOf={personOf} />
              </div>
            )}
          </div>
        )}
      </section>
      {rateMissing && (
        <p role="alert" className="my-3 rounded-xl bg-owe/5 px-3.5 py-3 text-pretty">
          這本帳的匯率沒有填好，外幣暫時當成一比一計算，金額不準。請先到網站這本帳的「設定」更新匯率，再付款。
        </p>
      )}

      <ExpenseList
        tripId={trip.id}
        expenses={expenses}
        members={members}
        currentUserId={me}
        exchangeRate={trip.exchange_rate}
        foreignCurrency={trip.foreign_currency}
        startDate={trip.start_date}
        endDate={trip.end_date}
        keepRepayments
      />
      <AddExpenseModal tripId={trip.id} members={members} currentUserId={me} foreignCurrency={trip.foreign_currency} />
    </main>
  )
}
