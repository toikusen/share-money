'use client'

import { useState, useTransition } from 'react'
import { deleteTripAction, updateExchangeRateAction } from '@/lib/actions/trips'
import type { ForeignCurrency, LedgerType } from '@/types/database'
import { DeleteTripButton } from './DeleteTripButton'
import { EditTripInfoForm } from './EditTripInfoForm'
import { ManagerSettings } from './ManagerSettings'
import { MemberSheet, quietClass, SheetAlert } from './MemberSheet'
import { TripCurrencyEditor } from './TripCurrencyEditor'

type Props = {
  tripId: string
  name: string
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
  accounts: { id: string; name: string; photo?: string; manager: boolean }[]
}

const headingClass = 'mb-2 text-lg font-bold text-ink'
const sectionClass = 'border-t border-edge pt-4'

/** 「設定」: everything about the ledger itself. Lists only what this person may do, deleting last. */
export function TripSettings({ tripId, name, type, startDate, endDate, isCreator, foreignCurrency, exchangeRate, rates, accounts }: Props) {
  const [open, setOpen] = useState<'settings' | 'managers' | null>(null)
  // Any member may start a foreign currency or correct the rate
  const currency = rates
    ? <TripCurrencyEditor tripId={tripId} currency={foreignCurrency} rate={exchangeRate} rates={rates} />
    : foreignCurrency && <RateForm tripId={tripId} currency={foreignCurrency} rate={exchangeRate} />
  if (!isCreator && !currency) return null

  return (
    <>
      <button type="button" onClick={() => setOpen('settings')}
        className="min-h-11 min-w-11 rounded-lg px-1 text-right font-semibold text-accent-deep focus-visible:outline-2 focus-visible:outline-accent">
        設定
      </button>
      {open === 'settings' && (
        <MemberSheet title="帳本設定" step="settings" onClose={() => setOpen(null)}>
          {isCreator && (
            <EditTripInfoForm tripId={tripId} name={name} type={type} startDate={startDate} endDate={endDate} onSaved={() => setOpen(null)} />
          )}
          {currency && (
            <section className={isCreator ? sectionClass : ''}>
              <h3 className={headingClass}>外幣</h3>
              {currency}
            </section>
          )}
          {isCreator && (
            <>
              <section className={sectionClass}>
                <h3 className={headingClass}>管理者</h3>
                <button type="button" onClick={() => setOpen('managers')} className={`${quietClass} bg-fill`}>設定管理者</button>
              </section>
              <section className={sectionClass}>
                <DeleteTripButton action={deleteTripAction.bind(null, tripId)} label="刪除帳本" />
              </section>
            </>
          )}
        </MemberSheet>
      )}
      {open === 'managers' && <ManagerSettings tripId={tripId} members={accounts} onClose={() => setOpen(null)} />}
    </>
  )
}

/** The ledger has expenses: its currency is fixed, the rate is not. */
function RateForm({ tripId, currency, rate }: { tripId: string; currency: ForeignCurrency; rate: number | null }) {
  const [value, setValue] = useState(String(rate ?? ''))
  const [result, setResult] = useState<{ error?: string } | null>(null)
  const [isPending, startTransition] = useTransition()

  function onSubmit(event: React.FormEvent) {
    event.preventDefault()
    setResult(null)
    const next = parseFloat(value)
    if (!(next > 0)) { setResult({ error: '匯率必須大於 0' }); return }
    startTransition(async () => {
      const res = await updateExchangeRateAction(tripId, next)
        .catch(() => ({ error: '不確定有沒有更新。請檢查網路，再看一次匯率。' }))
      startTransition(() => setResult('error' in res ? res : {}))
    })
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
    </form>
  )
}
