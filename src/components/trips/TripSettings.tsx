'use client'

import { useState } from 'react'
import { OriginalText } from '@/components/blocks/Blocking'
import { ReportButton } from '@/components/reports/ReportButton'
import { TroubleNote } from '@/components/TroubleNote'
import { useAttempt } from '@/lib/use-attempt'
import { useWrite } from '@/lib/use-write'
import { write } from '@/lib/write'
import type { Versions } from '@/lib/utils/setting'
import type { ForeignCurrency, LedgerType } from '@/types/database'
import { DeleteTripButton } from './DeleteTripButton'
import { EditTripInfoForm } from './EditTripInfoForm'
import { ManagerSettings } from './ManagerSettings'
import { MemberSheet, quietClass, SheetAlert } from './MemberSheet'
import { TripCurrencyEditor } from './TripCurrencyEditor'

type Props = {
  tripId: string
  name: string
  /** The name is not the real one */
  hidden?: boolean
  type: LedgerType
  startDate: string | null
  endDate: string | null
  /** Renames, picks managers and deletes; the database refuses everyone else */
  isCreator: boolean
  /** null = TWD only */
  foreignCurrency: ForeignCurrency | null
  exchangeRate: number | null
  /** While the currency itself can still be chosen; null = only the rate */
  rates: Record<ForeignCurrency, number | null> | null
  /** Everyone who can be a manager */
  accounts: React.ComponentProps<typeof ManagerSettings>['members']
  /** Of everything above; missing from a database without 0036, where nothing can be saved */
  versions: Versions | undefined
}

const headingClass = 'mb-2 text-lg font-bold text-ink'
const sectionClass = 'border-t border-edge pt-4'

/** 「設定」 on the page of a ledger */
export function TripSettings(props: Props) {
  const { tripId, accounts } = props
  const [open, setOpen] = useState<'settings' | 'managers' | null>(null)

  return (
    <>
      <button type="button" onClick={() => setOpen('settings')}
        className="min-h-11 min-w-11 rounded-lg px-1 text-right font-semibold text-accent-deep focus-visible:outline-2 focus-visible:outline-accent">
        設定
      </button>
      {open === 'settings' && (
        <MemberSheet title="帳本設定" step="settings" onClose={() => setOpen(null)}>
          <TripSettingsForms {...props} onSaved={() => setOpen(null)} onManagers={() => setOpen('managers')} />
        </MemberSheet>
      )}
      {open === 'managers' && <ManagerSettings tripId={tripId} members={accounts} onClose={() => setOpen(null)} />}
    </>
  )
}

type FormsProps = Omit<Props, 'accounts'> & {
  /** Name, type and dates */
  onSaved: () => void
  onManagers: () => void
}

/** Everything about the ledger itself. Lists only what this person may do, deleting last. */
export function TripSettingsForms({ tripId, name, hidden, type, startDate, endDate, isCreator, foreignCurrency, exchangeRate, rates, versions, onSaved, onManagers }: FormsProps) {
  // The form that was opened stays until it is saved: when somebody else starts a
  // currency, or records the first expense, another one would replace it with the input.
  const [opened, setOpened] = useState<{ rates: Props['rates']; currency: ForeignCurrency | null } | null>({ rates, currency: foreignCurrency })
  const form = opened ?? { rates, currency: foreignCurrency }
  // Any member may start a foreign currency or correct the rate
  const currency = form.rates
    ? <TripCurrencyEditor tripId={tripId} currency={form.currency} rate={exchangeRate} rates={form.rates} versions={versions} onSaved={() => setOpened(null)} />
    : form.currency && <RateForm tripId={tripId} currency={form.currency} rate={exchangeRate} versions={versions} />

  return (
    <>
      {isCreator && (
        <EditTripInfoForm tripId={tripId} name={name} type={type} startDate={startDate} endDate={endDate} versions={versions} onSaved={onSaved} />
      )}
      {currency && (
        <section className={isCreator ? sectionClass : ''}>
          <h3 className={headingClass}>外幣</h3>
          {currency}
        </section>
      )}
      {!isCreator && (
        <section className={currency ? sectionClass : ''}>
          {hidden && <OriginalText kind="trip" tripId={tripId} targetId={tripId} about={name} />}
          <ReportButton kind="trip" tripId={tripId} targetId={tripId} label="檢舉這本帳本的名稱" />
        </section>
      )}
      {isCreator && (
        <>
          <section className={sectionClass}>
            <h3 className={headingClass}>管理者</h3>
            <button type="button" onClick={onManagers} className={`${quietClass} bg-fill`}>設定管理者</button>
          </section>
          <section className={sectionClass}>
            <DeleteTripButton tripId={tripId} label="刪除帳本" />
          </section>
        </>
      )}
    </>
  )
}

/** The ledger has expenses: its currency is fixed, the rate is not. */
function RateForm({ tripId, currency, rate, versions }: { tripId: string; currency: ForeignCurrency; rate: number | null; versions: Versions | undefined }) {
  const [value, setValue] = useState(String(rate ?? ''))
  const [result, setResult] = useState<{ error?: string } | null>(null)
  const { run, busy: isPending, trouble, setTrouble } = useWrite()
  const attempt = useAttempt(versions)

  function onSubmit(event: React.FormEvent) {
    event.preventDefault()
    setResult(null)
    const next = parseFloat(value)
    if (!(next > 0)) { setResult({ error: '匯率必須大於 0' }); return }
    void run(() => attempt(next, stamp => write('updateExchangeRate', stamp, tripId, currency, next)), () => setResult({}))
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-wrap items-center gap-2 text-base text-ink-2">
      <label htmlFor="trip-rate">1 {currency} =</label>
      <input
        id="trip-rate"
        type="number"
        step="0.0001"
        min="0.0001"
        required
        value={value}
        onChange={e => { setValue(e.target.value); setResult(null) }}
        className="min-h-11 w-28 min-w-0 rounded-[10px] bg-fill px-3 text-right font-mono tabular-nums text-ink focus:outline-none focus:ring-2 focus:ring-accent/35"
      />
      <span>TWD</span>
      <button type="submit" disabled={isPending}
        className="min-h-11 rounded-xl bg-accent/10 px-4 font-semibold text-accent-deep transition-colors hover:bg-accent/15 disabled:opacity-50">
        {isPending ? '更新中…' : '更新匯率'}
      </button>
      <span role="status" className="basis-full empty:hidden">{result && !result.error && '已更新匯率'}</span>
      {result?.error && <div className="basis-full"><SheetAlert>{result.error}</SheetAlert></div>}
      <TroubleNote trouble={trouble} onChange={setTrouble} />
    </form>
  )
}
