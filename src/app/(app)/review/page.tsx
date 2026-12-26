import Link from 'next/link'
import { getPendingSettlements } from '@/lib/reviews'
import { PendingSettlementList } from '@/components/review/PendingSettlementList'

export default async function ReviewPage() {
  const settlements = await getPendingSettlements()

  return (
    <main className="max-w-lg mx-auto px-5 py-7">
      <div className="flex items-center gap-2.5 mb-5">
        <Link
          href="/trips"
          aria-label="返回帳本"
          className="p-2 -ml-2 rounded-lg text-ink-3 hover:text-ink-2 transition-colors"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </Link>
        <h1 className="text-base font-bold text-ink">待確認還款</h1>
        {settlements.length > 0 && (
          <span className="text-xs text-ink-4 ml-auto">{settlements.length} 筆</span>
        )}
      </div>

      {settlements.length === 0 ? (
        <div className="text-center py-16 flex flex-col gap-1.5">
          <p className="text-sm text-ink-4">沒有待確認的還款</p>
          <p className="text-xs text-ink-4">處理過的紀錄可以在各帳本的「活動」頁查看</p>
        </div>
      ) : (
        <PendingSettlementList settlements={settlements} />
      )}
    </main>
  )
}
