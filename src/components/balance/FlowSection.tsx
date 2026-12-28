import { Amount } from '@/components/Amount'
import { MemberAvatar } from '@/components/MemberAvatar'
import { formatTWD } from '@/lib/utils/currency'
import { flowGroups, type FlowGroup, type SettlementRow } from '@/lib/utils/settlement-view'
import type { PersonOf } from './SettlementCards'
import { callName } from './SettlementDetails'

/** Percent of the width left next to an avatar */
const SHARE = 60
/** Longer than this (NT$1,234,567) does not fit next to an arrow on a phone: then top to bottom */
const LONG_AMOUNT = 12

/**
 * 全員流向: who pays whom, by receiver. What was sent but not confirmed is
 * written apart and is not in the receiver's total. Only shows; paying and
 * confirming are on the cards above. Payments that wait for a confirmation
 * elsewhere, and totals it will change, are marked instead of asked for.
 */
export function FlowSection({ rows, everyone, meId, personOf }: {
  rows: SettlementRow[]
  everyone: string[]
  meId: string
  personOf: PersonOf
}) {
  const open = rows.filter(r => r.remainingTWD > 0)
  const waits = open.filter(r => r.waitFor.length > 0).length
  const unpaid = open.length - waits
  const pending = rows.filter(r => r.pendingTWD > 0).length
  const even = everyone.filter(id => !rows.some(r => r.from === id || r.to === id)).map(id => callName(personOf, id))
  const facts = [
    `${everyone.length} 人`,
    unpaid > 0 && `還有 ${unpaid} 筆沒付`,
    waits > 0 && `${waits} 筆先等確認`,
    pending > 0 && `${pending} 筆待確認`,
    even.length > 0 && `${even.join('、')}已打平`,
  ].filter(Boolean)

  return (
    <section aria-labelledby="flow" className="@container pt-6">
      <h2 id="flow" className="text-xl font-bold">全員流向</h2>
      <p className="pt-1 pb-3 text-[.9375rem] text-ink-2 text-pretty wrap-anywhere">{facts.join('，')}</p>
      {open.some(r => r.waitFor.length > 0 || r.recount) && (
        <p className="pb-3 text-[.9375rem] font-semibold text-amber-800 text-pretty">確認後，付款對象和金額可能會變。</p>
      )}
      <ul>
        {flowGroups(rows, meId).map(group => <Group key={group.to} group={group} personOf={personOf} />)}
      </ul>
    </section>
  )
}

function Group({ group, personOf }: { group: FlowGroup; personOf: PersonOf }) {
  const receiver = personOf(group.to)
  const { remainingTWD, pendingTWD, recount, rows } = group
  const amounts = [remainingTWD, pendingTWD, ...rows.flatMap(r => [r.remainingTWD, r.pendingTWD])]
  const beside = amounts.every(a => formatTWD(a).length <= LONG_AMOUNT)
  // `beside`: payers | bracket and arrow | receiver. Otherwise, and in narrow boxes, one below the other.
  return (
    <li data-flow={group.to} className={`border-t border-edge py-3.5 ${beside ? 'grid grid-cols-[minmax(0,1fr)_1.75rem_minmax(0,auto)] items-center gap-x-1.5 @max-[18rem]:block' : ''}`}>
      <ul className="min-w-0">
        {rows.map((row, i) => {
          const payer = personOf(row.from)
          const waiting = row.remainingTWD === 0
          const strong = payer.self ? 'font-bold text-accent-deep' : 'text-ink'
          return (
            <li key={row.from} className="relative py-1">
              <div className={`flex items-center gap-2.5 rounded-xl py-1.5 px-2 ${payer.self ? 'bg-accent/10' : ''}`}>
                <MemberAvatar {...payer} className="text-base @max-[250px]:hidden" />
                <div className="min-w-0">
                  <p className={`wrap-anywhere ${strong}`}>{callName(personOf, row.from)}{payer.guest && '（臨時）'}</p>
                  <p><Amount share={SHARE} className={strong}>{formatTWD(waiting ? row.pendingTWD : row.remainingTWD)}</Amount></p>
                  {row.pendingTWD > 0 && (
                    <p className="mt-0.5 inline-block rounded bg-amber-500/15 px-1.5 py-0.5 text-sm font-semibold text-amber-800 wrap-anywhere">
                      {!waiting && <>另有 <Amount share={50} rem={.875}>{formatTWD(row.pendingTWD)}</Amount> </>}等{callName(personOf, row.to)}確認
                    </p>
                  )}
                  {row.waitFor.length > 0 && (
                    <p className="mt-0.5 w-fit rounded bg-amber-500/15 px-1.5 py-0.5 text-sm font-semibold text-amber-800 wrap-anywhere">
                      先等{row.waitFor.map(id => callName(personOf, id)).join('、')}確認
                    </p>
                  )}
                </div>
              </div>
              {beside && (
                <span aria-hidden="true" className="absolute inset-y-0 left-full w-2.5 @max-[18rem]:hidden">
                  <span className="absolute inset-x-0 top-1/2 h-0.5 -translate-y-1/2 bg-accent-soft" />
                  {rows.length > 1 && (
                    <span className={`absolute right-0 w-0.5 bg-accent-soft ${i === 0 ? 'top-1/2 bottom-0' : i === rows.length - 1 ? 'top-0 bottom-1/2' : 'inset-y-0'}`} />
                  )}
                </span>
              )}
            </li>
          )
        })}
      </ul>
      <span className={`text-accent-soft ${beside ? '@max-[18rem]:my-1 @max-[18rem]:block @max-[18rem]:pl-3' : 'my-1 block pl-3'}`}>
        <span className="sr-only">付給</span>
        <svg aria-hidden="true" viewBox="0 0 24 12" fill="none" stroke="currentColor" strokeWidth="2" className={`w-6 ${beside ? 'ml-[.25rem] @max-[18rem]:ml-0 @max-[18rem]:my-2 @max-[18rem]:rotate-90' : 'my-2 rotate-90'}`}>
          <path d="M0 6H22M17 1L22 6L17 11" />
        </svg>
      </span>
      <div className={beside
        ? 'flex min-w-0 flex-col items-center gap-1 text-center @max-[18rem]:flex-row @max-[18rem]:gap-2.5 @max-[18rem]:pl-1.5 @max-[18rem]:text-left'
        : 'flex items-center gap-2.5 pl-1.5'}>
        <MemberAvatar {...receiver} className="text-xl @max-[250px]:hidden" />
        <div className="min-w-0">
          <p className={`max-w-[9rem] font-semibold wrap-anywhere @max-[18rem]:max-w-none ${receiver.self ? 'text-accent-deep' : ''}`}>{callName(personOf, group.to)}</p>
          {remainingTWD > 0 && recount && <p className="max-w-[9rem] text-[.9375rem] text-ink-2 @max-[18rem]:max-w-none">確認後會重新計算</p>}
          {remainingTWD > 0 && !recount && (
            <p>
              <span className="text-[.9375rem] text-ink-2">{pendingTWD > 0 ? '還要收' : '合計要收'}</span>{' '}
              <Amount share={SHARE} className="block">{formatTWD(remainingTWD)}</Amount>
            </p>
          )}
          {pendingTWD > 0 && (
            <p className="text-[.9375rem] text-ink-2">{remainingTWD > 0 && !recount ? '另有待確認' : '待確認'} <Amount share={SHARE} rem={1} className="block">{formatTWD(pendingTWD)}</Amount></p>
          )}
        </div>
      </div>
    </li>
  )
}
