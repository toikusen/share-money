'use client'

import { useState, useTransition } from 'react'
import { updateTripInfoAction } from '@/lib/actions/trips'
import { LedgerTypeGrid } from '@/components/trips/LedgerTypeGrid'
import { SheetAlert } from '@/components/trips/MemberSheet'
import type { DateMode } from '@/lib/utils/ledger-type'
import type { LedgerType } from '@/types/database'

type Props = {
  tripId: string
  name: string
  type: LedgerType
  startDate: string | null
  endDate: string | null
  onSaved: () => void
}

const inputClass =
  'w-full bg-fill border-0 rounded-[10px] px-3 py-2.5 min-h-11 min-w-0 text-base text-ink focus:outline-none focus:ring-2 focus:ring-accent/35'

const DATE_MODES: ReadonlyArray<[DateMode, string]> = [
  ['single', '單日'],
  ['range', '多天區間'],
  ['none', '不指定'],
]

function deriveDateMode(start: string, end: string): DateMode {
  if (!start && !end) return 'none'
  if (start && start === end) return 'single'
  return 'range'
}

/** Name, type and dates of a ledger; its creator only. */
export function EditTripInfoForm({ tripId, name, type: initialType, startDate, endDate, onSaved }: Props) {
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [type, setType] = useState<LedgerType>(initialType)
  const [dateMode, setDateMode] = useState<DateMode>(deriveDateMode(startDate ?? '', endDate ?? ''))

  const handleSubmit = (formData: FormData) => {
    setError(null)
    startTransition(async () => {
      const result = await updateTripInfoAction(tripId, formData)
        .catch(() => ({ error: '不確定有沒有儲存。請檢查網路，再看一次帳本。' }))
      if (result && 'error' in result && result.error) { startTransition(() => setError(result.error ?? null)); return }
      onSaved()
    })
  }

  return (
    <form onSubmit={e => { e.preventDefault(); handleSubmit(new FormData(e.currentTarget)) }} className="flex flex-col gap-3 w-full">
      <input type="hidden" name="type" value={type} />
      <input type="hidden" name="date_mode" value={dateMode} />
      <div>
        <label htmlFor="edit-trip-name" className="block text-sm font-medium text-ink-2 mb-1.5">帳本名稱</label>
        <input
          id="edit-trip-name"
          name="name"
          type="text"
          required
          defaultValue={name}
          className={inputClass}
        />
      </div>
      <div>
        <p className="text-sm font-medium text-ink-2 mb-1.5">類型</p>
        <LedgerTypeGrid value={type} onChange={setType} />
      </div>
      <div>
        <p className="text-sm font-medium text-ink-2 mb-1.5">日期<span className="text-ink-4 font-normal ml-1">（選填）</span></p>
        <div className="flex bg-fill rounded-[9px] p-0.5 gap-0.5 mb-2">
          {DATE_MODES.map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              onClick={() => setDateMode(mode)}
              aria-pressed={dateMode === mode}
              className={`flex-1 min-h-11 text-sm font-semibold rounded-[7px] px-1 transition-all ${
                dateMode === mode ? 'bg-white text-ink shadow-card' : 'text-ink-3'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        {dateMode === 'single' && (
          <input name="start_date" type="date" aria-label="日期" defaultValue={startDate ?? ''} className={inputClass} />
        )}
        {dateMode === 'range' && (
          <div className="flex flex-wrap items-center gap-2">
            <input
              name="start_date"
              type="date"
              aria-label="開始日期"
              defaultValue={startDate ?? ''}
              className={`${inputClass} flex-1`}
            />
            <span className="text-ink-4 text-sm shrink-0" aria-hidden="true">–</span>
            <input
              name="end_date"
              type="date"
              aria-label="結束日期"
              defaultValue={endDate ?? ''}
              className={`${inputClass} flex-1`}
            />
          </div>
        )}
      </div>
      {error && <SheetAlert>{error}</SheetAlert>}
      <button
        type="submit"
        disabled={isPending}
        className="min-h-11 w-full rounded-xl bg-accent px-3 text-base font-semibold text-white transition-colors hover:bg-accent-deep disabled:opacity-60"
      >
        {isPending ? '儲存中...' : '儲存名稱和日期'}
      </button>
    </form>
  )
}
