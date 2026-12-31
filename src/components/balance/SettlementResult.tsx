import Link from 'next/link'
import { actionClass, MyTransfer, StatusCard, type PersonOf } from '@/components/balance/SettlementCards'
import { selfWaitingText } from '@/lib/utils/member-merge'
import { selfWaiting, type SettlementRow, type SettlementView } from '@/lib/utils/settlement-view'

/**
 * Sent someone more than the current pairing asks for (it changed since): once
 * they confirm, I owe the others less, so paying now could mean paying twice.
 */
export const waitingFor = (view: SettlementView, meId: string): string[] =>
  [...new Set(view.mine.filter(r => r.from === meId).flatMap(r => r.waitFor))]

/** What I pay and get, or that there is nothing to do. The same on the website and in the iPhone app. */
export function SettlementResult({ view, meId, everyone, personOf, estimate, action, confirm }: {
  view: SettlementView
  meId: string
  everyone: string[]
  personOf: PersonOf
  estimate: (amountTWD: number) => string | null
  action?: (row: SettlementRow) => React.ReactNode
  confirm?: React.ReactNode
}) {
  const waitFor = waitingFor(view, meId)
  const waitFirst = waitFor.length > 0
  // Somebody sent me more than the pairing asks for: what I still get changes too
  const overReceived = view.mine.some(r => r.to === meId && r.remainingTWD > 0) ? view.mine.filter(r => r.to === meId && r.overTWD > 0) : []
  const toSelf = selfWaiting(view.payments, meId)

  return (
    <div className="rounded-2xl border border-edge bg-white px-[18px]">
      {waitFirst && (
        <p className="border-b border-edge py-4 text-center text-[1.0625rem] text-ink text-pretty wrap-anywhere">
          你付給{waitFor.map(to => personOf(to).name).join('、')}的錢還在等確認，請等確認後再付其他款項，以免多付。
        </p>
      )}
      {overReceived.length > 0 && (
        <p className="border-b border-edge py-4 text-center text-[1.0625rem] text-ink text-pretty wrap-anywhere">
          {overReceived.map(r => personOf(r.from).name).join('、')}付給你的錢還在等你確認。確認後會重新計算，付款對象和金額可能會變。
        </p>
      )}
      {view.status === 'open' ? (
        <ul>
          {view.mine.map(row => (
            <MyTransfer key={`${row.from}>${row.to}`} row={row} personOf={personOf} estimate={estimate} action={action?.(row)} confirm={confirm} />
          ))}
        </ul>
      ) : view.status === 'allSettled' ? (
        <StatusCard people={everyone.map(personOf)} title="大家都結清了">
          {toSelf.mine + toSelf.others === 0 ? '這本帳沒有未付或待確認的款項。' : '這本帳沒有未付的款項。'}
          {toSelf.others > 0 && `${selfWaitingText(toSelf.others, false)}。`}
        </StatusCard>
      ) : view.status === 'meSettled' ? (
        <StatusCard people={[personOf(meId)]} title="你已經結清了">你沒有要付或要收的錢。</StatusCard>
      ) : view.hasExcludedExpenses ? (
        <StatusCard people={null} title="目前沒有算進結算的費用">曾被拒絕的費用不會算進來，請記這筆帳的人修改後再存一次。</StatusCard>
      ) : (
        <StatusCard people={null} title="還沒有費用">記下第一筆費用後，這裡會列出誰要給誰多少錢。</StatusCard>
      )}
      {toSelf.mine > 0 && (
        <div className="border-t border-edge py-4 text-center text-[1.0625rem] text-ink-2 text-pretty">
          <p>{selfWaitingText(toSelf.mine, true)}。</p>
          {confirm ?? <Link href="/review" className={`${actionClass} mt-[15px]`}>查看並處理</Link>}
        </div>
      )}
      {view.leftoverText && (
        <p className="border-t border-edge py-4 text-center text-[1.0625rem] text-ink-2 text-pretty">{view.leftoverText}</p>
      )}
    </div>
  )
}
