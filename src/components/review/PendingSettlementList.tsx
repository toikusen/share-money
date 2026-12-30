'use client'

import Link from 'next/link'
import { TroubleNote } from '@/components/TroubleNote'
import { useWrite } from '@/lib/use-write'
import { write } from '@/lib/write'
import { formatAmount } from '@/lib/utils/currency'
import { selfRepaymentNote } from '@/lib/utils/member-merge'
import type { PendingSettlement } from '@/lib/reviews'

/** Also when none is left, so that what happened to the last one stays on the page. */
export function PendingSettlementList({ settlements }: { settlements: PendingSettlement[] }) {
  const { run, busy: pending, trouble, setTrouble } = useWrite()

  return (
    <div className="flex flex-col gap-4">
      <TroubleNote trouble={trouble} onChange={setTrouble} />

      {settlements.length === 0 && (
        <div className="text-center py-16 flex flex-col gap-1.5">
          <p className="text-sm text-ink-4">沒有待確認的還款</p>
          <p className="text-xs text-ink-4">處理過的紀錄可以在各帳本的「活動」頁查看</p>
        </div>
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
                    {s.self
                      ? selfRepaymentNote('pending')
                      : <>{s.payerName} 表示已還你 <span className="font-mono tabular-nums">{formatAmount(s.amount, s.currency)}</span></>}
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
                  onClick={() => run(() => write('rejectSettlement', s.id, s.tripId))}
                  className="flex-1 rounded-lg border border-line text-[13px] font-medium text-ink-2 py-2 hover:bg-fill transition-colors disabled:opacity-50"
                >
                  拒絕
                </button>
                <button
                  type="button"
                  disabled={pending}
                  onClick={() => run(() => write('confirmSettlement', s.id, s.tripId))}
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
