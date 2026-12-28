'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { confirmSettlementAction, rejectSettlementAction } from '@/lib/actions/expenses'
import { formatAmount } from '@/lib/utils/currency'
import type { PendingSettlement } from '@/lib/reviews'

export function PendingSettlementList({ settlements }: { settlements: PendingSettlement[] }) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)

  function run(action: () => Promise<{ error?: string; success?: boolean }>) {
    setError(null)
    startTransition(async () => {
      const res = await action()
      if (res?.error) { setError(res.error); return }
      // Wrapped again after the await, so `pending` keeps every button disabled
      // until the handled row is gone.
      startTransition(() => router.refresh())
    })
  }

  return (
    <div className="flex flex-col gap-4">
      {error && (
        <p className="text-sm text-owe bg-owe/5 rounded-lg px-3 py-2">{error}</p>
      )}

      <div className="flex flex-col gap-2.5">
        {settlements.map(s => {
          return (
            <div key={s.id} className="bg-white rounded-2xl shadow-card p-4 flex flex-col gap-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <Link
                    href={`/trips/${s.tripId}`}
                    className="text-[11.5px] text-accent hover:text-accent-deep font-medium"
                  >
                    {s.tripName}
                  </Link>
                  <div className="font-medium text-[15px] text-ink break-words mt-0.5">還款確認</div>
                  <div className="text-xs text-ink-4 mt-0.5">
                    {s.payerName} 表示已還你 <span className="font-mono tabular-nums">{formatAmount(s.amount, s.currency)}</span>
                  </div>
                </div>
                <div className="text-[15px] font-semibold font-mono tabular-nums text-ink whitespace-nowrap shrink-0">
                  {formatAmount(s.amount, s.currency)}
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={pending}
                  onClick={() => run(() => rejectSettlementAction(s.id, s.tripId))}
                  className="flex-1 rounded-lg border border-line text-[13px] font-medium text-ink-2 py-2 hover:bg-fill transition-colors disabled:opacity-50"
                >
                  拒絕
                </button>
                <button
                  type="button"
                  disabled={pending}
                  onClick={() => run(() => confirmSettlementAction(s.id, s.tripId))}
                  className="flex-1 rounded-lg bg-gain/10 text-[13px] font-semibold text-gain py-2 hover:bg-gain/15 transition-colors disabled:opacity-50"
                >
                  確認收款
                </button>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
