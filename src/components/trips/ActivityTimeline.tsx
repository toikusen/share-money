import { OriginalText } from '@/components/blocks/Blocking'
import { ReportButton } from '@/components/reports/ReportButton'
import { formatActivityText } from '@/lib/utils/activity'
import { formatExpenseDateTime } from '@/lib/utils/datetime'
import type { ActivityEvent } from '@/types/database'

export type ActivityRow = {
  id: string
  created_at: string
  actor_id: string
  actor: { display_name: string } | null
  hidden?: boolean
} & ActivityEvent

// 紅綠保留金錢語意,但事件類型仍可分色:新增=gain、編輯=accent、刪除=owe
function dotClass(action: ActivityRow['action']): string {
  switch (action) {
    case 'expense.created': return 'bg-gain'
    case 'expense.updated': return 'bg-accent'
    case 'expense.deleted': return 'bg-owe'
    case 'expense.rejected': return 'bg-owe'
    case 'settlement.rejected': return 'bg-owe'
    default: return 'bg-edge'
  }
}

/** What was done in a ledger, newest first. The same on the website and in the iPhone app. */
export function ActivityTimeline({ rows, tripId, me, nameOf }: { rows: ActivityRow[]; tripId: string; me: string; nameOf: (userId: string) => string }) {
  if (rows.length === 0) return <p className="text-center text-sm text-ink-4 py-10">尚無操作紀錄</p>
  const textOf = (row: ActivityRow) => formatActivityText(row, row.actor?.display_name ?? '未知成員', nameOf, row.actor_id)
  return (
    <ol className="relative ml-1.5 flex flex-col gap-5 border-l border-edge pl-5">
      {rows.map((row, i) => (
        <li key={row.id} className="relative anim-rise" style={{ animationDelay: `${Math.min(i * 50, 500)}ms` }}>
          <span
            aria-hidden="true"
            className={`absolute -left-[25px] top-1 h-2.5 w-2.5 rounded-full ring-4 ring-surface ${dotClass(row.action)}`}
          />
          <p className="text-sm text-ink">
            {textOf(row)}
          </p>
          <p className="font-mono tabular-nums text-[11px] text-ink-4 mt-1">
            {formatExpenseDateTime(row.created_at)}
          </p>
          {row.hidden && <div className="-ml-3"><OriginalText kind="activity" tripId={tripId} targetId={row.id} about={textOf(row)} /></div>}
          {row.actor_id !== me && <div className="-ml-3"><ReportButton kind="activity" tripId={tripId} targetId={row.id} label={`檢舉這筆紀錄：${textOf(row)}`} short /></div>}
        </li>
      ))}
    </ol>
  )
}
