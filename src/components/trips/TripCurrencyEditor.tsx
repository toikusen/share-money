'use client'

import { useState } from 'react'
import { FOREIGN_CURRENCIES } from '@/lib/utils/currency'
import { TroubleNote } from '@/components/TroubleNote'
import { useAttempt } from '@/lib/use-attempt'
import { useWrite } from '@/lib/use-write'
import { write } from '@/lib/write'
import type { Versions } from '@/lib/utils/setting'
import type { ForeignCurrency } from '@/types/database'

type Props = {
  tripId: string
  /** null = 還沒開外幣的帳本,先收起成一行入口 */
  currency: ForeignCurrency | null
  rate: number | null
  rates: Record<ForeignCurrency, number | null>
  versions: Versions | undefined
  onSaved: () => void
}

const DEFAULT_CURRENCY: ForeignCurrency = 'JPY'

/**
 * Shown in 帳本設定 while a trip's currency is still switchable: the foreign
 * currency is a dropdown, and switching it refills the rate from the pre-fetched
 * live table. Two entry states:
 * - currency = null: ledger is pure TWD, render a collapsed "開啟外幣記帳" link.
 * - currency set: the trip has no expenses yet, so the currency can still change.
 * Once a foreign ledger has expenses only the rate can change (TripSettings).
 */
export function TripCurrencyEditor({ tripId, currency: initialCurrency, rate: initialRate, rates, versions, onSaved }: Props) {
  const [open, setOpen] = useState(initialCurrency != null)
  const [currency, setCurrency] = useState<ForeignCurrency>(initialCurrency ?? DEFAULT_CURRENCY)
  const [rate, setRate] = useState(String(initialRate ?? rates[DEFAULT_CURRENCY] ?? ''))
  const { run, busy: pending, trouble, setTrouble } = useWrite()
  const attempt = useAttempt(versions)
  const button = initialCurrency == null ? '開啟' : '更新匯率'

  function onCurrencyChange(next: ForeignCurrency) {
    setCurrency(next)
    const live = rates[next]
    if (live != null) setRate(String(live))
  }

  function onSubmit(e: React.FormEvent) {
    e.preventDefault()
    const next = parseFloat(rate)
    void run(() => attempt([currency, next], stamp => write('updateTripCurrency', stamp, tripId, currency, next, button)), onSaved)
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="min-h-11 text-base font-semibold text-accent-deep"
      >
        ＋ 開啟外幣記帳
      </button>
    )
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-wrap items-center gap-2 text-base text-ink-2">
      <span>匯率 1</span>
      <select
        value={currency}
        onChange={e => onCurrencyChange(e.target.value as ForeignCurrency)}
        aria-label="外幣幣別"
        className="min-h-11 bg-fill border-0 rounded-[10px] px-2 text-ink focus:outline-none focus:ring-2 focus:ring-accent/35"
      >
        {FOREIGN_CURRENCIES.map(c => (
          <option key={c} value={c}>{c}</option>
        ))}
      </select>
      <span>=</span>
      <input
        value={rate}
        onChange={e => setRate(e.target.value)}
        type="number"
        step="0.0001"
        min="0.0001"
        aria-label="匯率"
        className="min-h-11 w-28 min-w-0 bg-fill border-0 rounded-[10px] px-3 text-ink text-right font-mono tabular-nums focus:outline-none focus:ring-2 focus:ring-accent/35"
      />
      <span>TWD</span>
      <button
        type="submit"
        disabled={pending}
        className="min-h-11 rounded-xl bg-accent/10 px-4 font-semibold text-accent-deep hover:bg-accent/15 transition-colors disabled:opacity-50"
      >
        {button}
      </button>
      {initialCurrency == null && (
        <p className="w-full text-ink-2">已記錄的台幣支出維持台幣，不會被換算</p>
      )}
      <TroubleNote trouble={trouble} onChange={setTrouble} />
    </form>
  )
}
