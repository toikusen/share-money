import { Amount } from '@/components/Amount'
import { MemberAvatar } from '@/components/MemberAvatar'
import { formatTWD } from '@/lib/utils/currency'
import type { SettlementLine } from '@/lib/utils/settlement-line'

const toneClass = { owe: 'text-owe', gain: 'text-gain', wait: 'text-ink-2', settled: 'text-ink-2' }

/** What the row on the ledger page says about my settlement. No line = it cannot be worked out, which is not settled. */
export function SettlementLineText({ line, face }: { line?: SettlementLine; face?: React.ComponentProps<typeof MemberAvatar> }) {
  return (
    <>
      {face && <MemberAvatar {...face} className="text-base @max-[14rem]:hidden" />}
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-baseline justify-between gap-x-3">
          <span className="min-w-0 wrap-anywhere text-[1.0625rem] font-semibold">{line?.text ?? '結算金額算不出來，請稍後再試'}</span>
          {line?.amountTWD != null && (
            <Amount rem={1.25} share={76} className={`ml-auto font-bold! ${toneClass[line.tone]}`}>{formatTWD(line.amountTWD)}</Amount>
          )}
        </span>
        {line?.notes.map(note => (
          <span key={note.text} className="flex flex-wrap items-baseline justify-between gap-x-3 text-[.9375rem] text-ink-2">
            <span className="min-w-0 wrap-anywhere">{note.text}</span>
            {note.amountTWD !== null && <Amount rem={.9375} share={76} className="ml-auto">{formatTWD(note.amountTWD)}</Amount>}
          </span>
        ))}
      </span>
    </>
  )
}
