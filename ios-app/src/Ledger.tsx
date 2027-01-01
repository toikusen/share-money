import { useEffect, useSyncExternalStore } from 'react'
import Link from 'next/link'
import { AddExpenseModal } from '@/components/expenses/AddExpenseModal'
import { ExpenseList } from '@/components/expenses/ExpenseList'
import { RateWarning } from '@/components/balance/RateWarning'
import { SettlementLineText } from '@/components/balance/SettlementLineText'
import { LedgerTypeIcon } from '@/components/trips/LedgerTypeIcon'
import { TripDates } from '@/components/trips/TripDates'
import type { AppLedger } from '@/lib/app-ledger'
import { CURRENCIES, isRate } from '@/lib/utils/currency'
import type { ForeignCurrency } from '@/types/database'
import { personIn } from './people'
import { askAboutRepayments } from './repayments'

const onResize = (changed: () => void) => { window.addEventListener('resize', changed); return () => window.removeEventListener('resize', changed) }
/** The native bar cuts a title off that does not fit between its back button and as much room on the right. */
function cutOff(title: string): boolean {
  const pen = document.createElement('canvas').getContext('2d')
  if (!pen) return false
  pen.font = '600 17px -apple-system, system-ui'
  return pen.measureText(title).width > window.innerWidth - 2 * 72
}

/** One ledger: what I owe, all expenses, and 記一筆. Amounts come from the server as they are. `readOnly`: without everything that sends something or needs the server. */
export function Ledger({ data, readOnly = false }: { data: AppLedger; readOnly?: boolean }) {
  const { me, trip, members, expenses, rateMissing, settlement } = data
  const currency = trip.foreign_currency as ForeignCurrency | null
  const personOf = personIn(data)
  const guests = members.filter(m => m.offline_trip_id).length
  const longName = useSyncExternalStore(onResize, () => cutOff(trip.name), () => false)
  const line = settlement?.line
  useEffect(() => { if (!readOnly) askAboutRepayments(me, trip.id) }, [me, trip.id, readOnly])

  return (
    <main className="mx-auto max-w-lg px-[20px] pt-3 pb-[calc(var(--dock-height,0px)+1rem)]">
      {longName && <h1 className="pb-1 text-center text-xl font-bold leading-snug text-balance wrap-anywhere">{trip.name}</h1>}
      <p className="flex flex-wrap items-center justify-center gap-x-3 text-center text-[.9375rem] text-ink-2">
        <LedgerTypeIcon type={trip.type} size={24} />
        {(trip.start_date || trip.end_date) && <span><TripDates start={trip.start_date} end={trip.end_date} withYear /></span>}
        {currency && isRate(trip.exchange_rate) && <span>{`1 ${CURRENCIES[currency].label} = NT$${trip.exchange_rate}`}</span>}
      </p>

      <Link href={`/trips/${trip.id}/balance`} data-settlement className="@container mt-2.5 block rounded-xl bg-accent/10 text-ink no-underline!">
        <span className="flex min-h-14 items-center gap-2 px-[12px] py-2">
          <SettlementLineText line={line} face={line && personOf(line.person ?? me)} />
          <span className="sr-only">，看結算</span>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="size-4 shrink-0 text-accent-deep">
            <path d="M9 18l6-6-6-6" />
          </svg>
        </span>
      </Link>
      {rateMissing && <RateWarning />}
      {!readOnly && <nav aria-label="這本帳本" className="flex flex-wrap justify-between gap-x-4 border-b border-edge py-1">
        {[['members', `${members.length} 人${guests > 0 ? `含 ${guests} 位臨時成員` : ''}`], ['activity', '操作紀錄'], ['settings', '設定']].map(([page, name]) => (
          <Link key={page} href={`/trips/${trip.id}/${page}`} className="inline-flex min-h-11 min-w-11 items-center font-semibold text-accent-deep">{name}</Link>
        ))}
      </nav>}

      <ExpenseList
        tripId={trip.id}
        expenses={expenses}
        members={members}
        currentUserId={me}
        exchangeRate={trip.exchange_rate}
        foreignCurrency={trip.foreign_currency}
        startDate={trip.start_date}
        endDate={trip.end_date}
        readOnly={readOnly}
      />
      {!readOnly && <AddExpenseModal tripId={trip.id} members={members} currentUserId={me} foreignCurrency={trip.foreign_currency} />}
    </main>
  )
}
