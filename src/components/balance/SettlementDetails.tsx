import { MemberAvatar } from '@/components/MemberAvatar'
import { CURRENCIES, formatAmount, formatTWD } from '@/lib/utils/currency'
import { formatExpenseDate } from '@/lib/utils/datetime'
import { breakdownTerms, type BreakdownTerm, type MemberBreakdown, type PaymentRecord, type SettlementRow } from '@/lib/utils/settlement-view'
import type { Currency } from '@/types/database'
import type { PersonOf } from './SettlementCards'

const summaryClass =
  'flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 text-lg font-semibold focus-visible:outline-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden'
const num = 'ml-auto min-w-0 wrap-anywhere font-mono font-semibold tabular-nums'

const LABELS: Record<BreakdownTerm['kind'], string> = {
  paid: '先付的費用', share: '該分攤的費用', sent: '已經還了', received: '已經收到',
}

function Chevron({ className }: { className: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className={`size-6 shrink-0 ${className}`}>
      <path d="M4.5 8.5l7.5 7.5 7.5-7.5" />
    </svg>
  )
}

/** Collapsed block at the bottom of the page. Native <details>: keyboard and screen readers work without script. */
export function Disclosure({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <details className="group/section border-t border-edge open:-mx-5 open:bg-white open:px-5">
      <summary className={`${summaryClass} py-[18px] text-accent-deep`}>
        {title}
        <Chevron className="group-open/section:rotate-180" />
      </summary>
      {children}
    </details>
  )
}

function Line({ label, amountTWD, className = '' }: { label: React.ReactNode; amountTWD: number; className?: string }) {
  return (
    <div className={`flex flex-wrap items-baseline justify-between gap-x-2.5 gap-y-1 py-[7px] ${className}`}>
      <span className="min-w-0 wrap-anywhere">{label}</span>
      <span className={num}>{formatTWD(amountTWD)}</span>
    </div>
  )
}

const callName = (personOf: PersonOf, id: string) => (personOf(id).self ? '你' : personOf(id).name)

function TransferLine({ row, personOf }: { row: SettlementRow; personOf: PersonOf }) {
  return (
    <>
      <Line label={`${callName(personOf, row.from)} 要給 ${callName(personOf, row.to)}`} amountTWD={row.amountTWD} />
      {row.pendingTWD > 0 && <p className="-mt-1.5 pb-1.5 text-right text-base text-ink-2">{row.remainingTWD > 0 ? `其中 ${formatTWD(row.pendingTWD)} 待確認` : '已登記付款，待確認'}</p>}
    </>
  )
}

function MemberCalc({ member, personOf }: { member: MemberBreakdown; personOf: PersonOf }) {
  const person = personOf(member.userId)
  const onlyLeftover = member.rows.length === 0 && member.tailTWD > 0
  const result = member.netTWD === 0 ? '剛好打平' : onlyLeftover ? '換算的零頭，不用給' : member.netTWD < 0 ? '還要付' : '還能收回'

  return (
    <details open={person.self} className="group/person border-t border-edge open:pb-[18px]">
      <summary className={`${summaryClass} py-[18px] group-open/person:text-xl`}>
        <span className="flex min-w-0 items-center gap-[9px]">
          <MemberAvatar {...person} />
          <span className="min-w-0 wrap-anywhere">{callName(personOf, person.id)}</span>
        </span>
        <Chevron className="group-open/person:rotate-180" />
      </summary>

      <div className="text-lg">
        {breakdownTerms(member).map(({ kind, sign, amountTWD }) => {
          const label = `${sign && `${sign} `}${LABELS[kind]}`
          if (kind !== 'share' || member.shares.length === 0) return <Line key={kind} label={label} amountTWD={amountTWD} />
          return (
            <details key={kind}>
              <summary className={`${summaryClass} flex-wrap py-2 font-medium! text-accent-deep`}>
                <span className="underline underline-offset-4">{label}</span>
                <span className={num}>{formatTWD(amountTWD)}</span>
              </summary>
              <ul className="mb-2.5 bg-fill px-3 py-2 text-base">
                {member.shares.map(s => (
                  <li key={s.expenseId} className="py-[7px]">
                    <Line label={s.title} amountTWD={s.shareTWD} className="py-0!" />
                    <p className="text-ink-2">
                      {formatExpenseDate(s.paidAt)}
                      {s.currency !== 'TWD' && `，${formatAmount(s.amount, s.currency)}`}
                    </p>
                  </li>
                ))}
              </ul>
            </details>
          )
        })}
        <Line label={result} amountTWD={member.netTWD} className="mt-2 border-t-2 border-ink-2 py-3.5! font-bold [&>span:last-child]:text-[min(1.38rem,12cqi)]" />
        {member.rows.length > 0 && (
          <div className="bg-fill px-2.5 py-2 text-[1.0625rem]">
            {member.rows.map(row => <TransferLine key={`${row.from}>${row.to}`} row={row} personOf={personOf} />)}
            {member.tailTWD > 0 && <Line label="換算的零頭，不用給" amountTWD={member.tailTWD} className="text-ink-2" />}
          </div>
        )}
      </div>
    </details>
  )
}

/** 金額怎麼算？ One subtraction per member, mine open. */
export function CalculationSection({ breakdowns, totalSpendTWD, personOf, foreignCurrency, exchangeRate }: {
  breakdowns: MemberBreakdown[]
  totalSpendTWD: number
  personOf: PersonOf
  foreignCurrency: Currency | null
  exchangeRate: number
}) {
  return (
    <Disclosure title="金額怎麼算？">
      {foreignCurrency && (
        <p className="pb-5 text-[1.0625rem] text-ink-2">
          1 {CURRENCIES[foreignCurrency].label}換 NT${exchangeRate.toLocaleString('zh-TW', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}，以下用台幣計算。
        </p>
      )}
      <div className="@container">
        {breakdowns.map(b => <MemberCalc key={b.userId} member={b} personOf={personOf} />)}
        <Line label="全帳本消費總額" amountTWD={totalSpendTWD} className="border-t border-edge py-[17px]! text-[1.0625rem] text-ink-2" />
      </div>
    </Disclosure>
  )
}

/** 查看付款紀錄: every recorded repayment, newest first. */
export function PaymentHistorySection({ payments, personOf }: { payments: PaymentRecord[]; personOf: PersonOf }) {
  const statusOf = (p: PaymentRecord) =>
    p.status === 'approved' ? '已確認' : p.status === 'rejected' ? '已拒絕，沒有算進來' : personOf(p.to).self ? '等你確認' : '等對方確認'
  return (
    <Disclosure title="查看付款紀錄">
      {payments.length === 0 ? (
        <p className="pb-5 text-[1.0625rem] text-ink-2">目前沒有付款紀錄。</p>
      ) : (
        <ul className="pb-3 text-[1.0625rem]">
          {payments.map(p => (
            <li key={p.id} className="pb-3 wrap-anywhere">
              {callName(personOf, p.from)} {p.status === 'approved' ? '已還給' : '登記還給'} {callName(personOf, p.to)}{' '}
              {p.currency === 'TWD' ? formatTWD(p.amount) : formatAmount(p.amount, p.currency)}，{statusOf(p)}。
              <span className="block text-base text-ink-2">{formatExpenseDate(p.paidAt)}</span>
            </li>
          ))}
        </ul>
      )}
    </Disclosure>
  )
}

/** 大家要給誰多少錢？ One arrow per transfer, all the same weight. */
export function OverviewSection({ rows, personOf }: { rows: SettlementRow[]; personOf: PersonOf }) {
  const face = (id: string) => (
    <span className="flex min-w-0 max-w-full flex-col items-center gap-2 text-xl font-bold @max-[18rem]:flex-row">
      <MemberAvatar {...personOf(id)} className="text-lg" />
      <span className="min-w-0 wrap-anywhere">{callName(personOf, id)}</span>
    </span>
  )
  return (
    <Disclosure title="大家要給誰多少錢？">
      <ul className="@container">
        {rows.map(row => (
          <li key={`${row.from}>${row.to}`} className="grid grid-cols-[minmax(0,1fr)_32%_minmax(0,1fr)] items-center gap-3 border-t border-edge py-4 text-center @max-[18rem]:flex @max-[18rem]:flex-col @max-[18rem]:gap-1">
            {face(row.from)}{' '}
            <span className="text-lg">
              <span className="block font-semibold text-accent-deep">要給</span>
              <svg aria-hidden="true" viewBox="0 0 110 14" fill="none" className="my-1 block h-3.5 w-full text-accent @max-[18rem]:hidden">
                <path d="M0 7H108M100 1L108 7L100 13" stroke="currentColor" strokeWidth="2" />
              </svg>
              <span className="whitespace-nowrap font-mono text-[min(1.06rem,5cqi)] font-semibold tabular-nums @max-[18rem]:text-[1.12rem]">{formatTWD(row.amountTWD)}</span>
              {row.pendingTWD > 0 && <span className="block text-base text-ink-2">{row.remainingTWD > 0 ? '部分待確認' : '待確認'}</span>}
            </span>{' '}
            {face(row.to)}
          </li>
        ))}
      </ul>
    </Disclosure>
  )
}
