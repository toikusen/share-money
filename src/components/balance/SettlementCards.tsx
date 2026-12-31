import Link from 'next/link'
import { MemberAvatar } from '@/components/MemberAvatar'
import { twdDigits, waitingText } from '@/lib/utils/currency'
import type { SettlementRow } from '@/lib/utils/settlement-view'

export type Person = { id: string; name: string; guest: boolean; self: boolean; photo: string | null }
export type PersonOf = (userId: string) => Person

export const actionClass =
  'flex w-full min-h-11 items-center justify-center rounded-[10px] border border-accent-soft bg-accent/5 px-2.5 py-3 text-lg font-semibold leading-normal text-accent-deep transition-colors hover:bg-accent/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent'

const mono = 'font-mono font-semibold tabular-nums whitespace-nowrap'

function Face({ person }: { person: Person }) {
  return (
    <span className="flex min-w-0 max-w-full flex-col items-center gap-[9px] @max-[18rem]:flex-row">
      <MemberAvatar {...person} className="text-2xl" />
      <span className="min-w-0 wrap-anywhere">{person.self ? '你' : person.name}</span>
    </span>
  )
}

function BigAmount({ amountTWD }: { amountTWD: number }) {
  // As large as fits on one line, however long the amount is
  const fit = `${Math.floor(95 / (twdDigits(amountTWD).length * 0.56 + 1.4))}cqi`
  return (
    <p style={{ '--fit': fit } as React.CSSProperties} className="mt-2.5 flex flex-wrap items-baseline justify-center gap-x-[.21em] font-mono text-[min(3rem,15cqi,var(--fit))] @max-[18rem]:text-[min(3rem,17cqi,var(--fit))] font-bold leading-[1.2] tracking-[-.055em] tabular-nums">
      <span className="font-sans text-[.48em] tracking-normal">NT$</span>
      <span>{twdDigits(amountTWD)}</span>
    </p>
  )
}

/** What waits without a rate: as recorded, on one line like the other amounts */
function BigWaiting({ children }: { children: string }) {
  return (
    <p style={{ '--fit': `${Math.floor(95 / (children.length * 0.62 + 0.5))}cqi` } as React.CSSProperties} className="mt-2.5 whitespace-nowrap font-mono text-[min(3rem,15cqi,var(--fit))] font-bold leading-[1.2] tracking-[-.055em] tabular-nums">
      {children}
    </p>
  )
}

/** Who has to confirm before this one is paid, or null when nobody has to */
export const waitFirstText = (row: SettlementRow, personOf: PersonOf): string | null =>
  row.waitFor.length > 0 ? `先等${row.waitFor.map(id => personOf(id).self ? '你' : personOf(id).name).join('、')}確認，再看這筆要不要付。` : null

/**
 * One transfer I am part of, as a sentence: 你 要給 張小美 NT$2,000.
 * `action` is the button that records a payment; it stays outside the size
 * container because its dialog is position: fixed.
 */
export function MyTransfer({ row, personOf, estimate, action, confirm }: {
  row: SettlementRow
  personOf: PersonOf
  /** Foreign-currency estimate of the amount shown, or null */
  estimate: (amountTWD: number) => string | null
  action: React.ReactNode
  /** Instead of the way to confirming what was sent to me */
  confirm?: React.ReactNode
}) {
  const from = personOf(row.from)
  const to = personOf(row.to)
  const waiting = row.remainingTWD === 0
  const partial = !waiting && row.pendingTWD > 0
  const amount = waiting ? row.pendingTWD : row.remainingTWD
  const tone = waiting || row.waitFor.length > 0 ? 'text-ink-2' : from.self ? 'text-owe' : 'text-gain'
  const asRecorded = waiting && row.pendingIn ? waitingText(row) : null
  const approx = asRecorded ? null : estimate(amount)
  const waitFirst = waitFirstText(row, personOf)

  return (
    <li className="border-edge py-[22px] text-center not-first:border-t">
      <div className="@container">
        <h2 className="grid grid-cols-[minmax(0,1fr)_24%_minmax(0,1fr)] items-start gap-x-2 text-2xl font-bold leading-[1.4] @max-[18rem]:flex @max-[18rem]:flex-col @max-[18rem]:items-center @max-[18rem]:gap-2.5">
          <Face person={from} />{' '}
          <span className={`flex flex-col-reverse gap-7 pt-[13px] text-[1.3rem] leading-tight @max-[18rem]:flex-row @max-[18rem]:items-center @max-[18rem]:gap-2 @max-[18rem]:pt-0 ${tone}`}>
            {waiting ? '已付給' : '要給'}
            <svg aria-hidden="true" viewBox="0 0 72 18" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" className="block h-[18px] w-full @max-[18rem]:w-[34px] @max-[18rem]:rotate-90">
              <path d="M3 9H68M60 2L68 9L60 16" />
            </svg>
          </span>{' '}
          <Face person={to} />
        </h2>
        {partial && <p className="mt-3 text-[1.0625rem] font-semibold text-ink-2">剩餘</p>}
        {asRecorded ? <BigWaiting>{asRecorded}</BigWaiting> : <BigAmount amountTWD={amount} />}
      </div>
      {approx && <p className="mt-2 text-[1.0625rem] text-ink-2">{approx}</p>}
      {partial && (
        <p className="mt-3 flex flex-wrap items-baseline justify-between gap-x-2.5 rounded-lg bg-fill px-3 py-2 text-[1.0625rem] text-ink-2">
          待確認 <span className={`${mono} text-ink`}>{waitingText(row)}</span>
        </p>
      )}
      {waitFirst && <p className="mt-2 text-[1.0625rem] font-semibold text-amber-800 text-pretty wrap-anywhere">{waitFirst}</p>}
      <Note row={row} from={from} to={to} waiting={waiting} />
      {to.self && row.pendingTWD > 0 && (confirm ?? <Link href="/review" className={`${actionClass} mt-[15px]`}>查看並確認收款</Link>)}
      {action && <div className="mt-[15px]">{action}</div>}
    </li>
  )
}

function Note({ row, from, to, waiting }: { row: SettlementRow; from: Person; to: Person; waiting: boolean }) {
  const text = row.pendingTWD > 0
    ? to.self
      ? '對方已登記付款，請核對是否收到。'
      : `等${to.name}確認收款，${waiting ? '這筆' : '待確認的'}不用再付。`
    : to.self && !from.guest && row.waitFor.length === 0 ? '等對方登記付款' : null
  return text && <p className="mt-2 text-[1.0625rem] text-ink-2 text-pretty wrap-anywhere">{text}</p>
}

/** Shown instead of the transfers when there is nothing for me to do. */
export function StatusCard({ people, title, children }: { people: Person[] | null; title: string; children: React.ReactNode }) {
  return (
    <div className="py-[38px] text-center">
      {people && (
        <>
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="mx-auto mb-3.5 size-[62px] text-gain">
            <circle cx="12" cy="12" r="10" strokeWidth="1.4" />
            <path d="m7.5 12 3 3 6-6" />
          </svg>
          <div className="mb-[18px] flex flex-wrap justify-center gap-y-1 p-1">
            {people.map(p => (
              <span key={p.id} className="-ml-1 flex rounded-full border-2 border-white"><MemberAvatar {...p} className="text-xl" /></span>
            ))}
          </div>
        </>
      )}
      <h2 className="text-[1.65rem] font-bold leading-[1.4]">{title}</h2>
      <p className="mt-2.5 text-[1.0625rem] text-ink-2 text-pretty wrap-anywhere">{children}</p>
    </div>
  )
}
