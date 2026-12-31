import { Amount } from '@/components/Amount'
import { MemberAvatar } from '@/components/MemberAvatar'
import { CURRENCIES, formatAmount, formatTWD, waitingText } from '@/lib/utils/currency'
import { formatExpenseDate } from '@/lib/utils/datetime'
import { isSelfRepayment, SELF_REPAYMENT, selfRepaymentNote } from '@/lib/utils/member-merge'
import { askedTWD, paidAheadTWD, repaymentTerms, type MemberBreakdown, type PaymentRecord } from '@/lib/utils/settlement-view'
import type { Currency } from '@/types/database'
import type { PersonOf } from './SettlementCards'

const summaryClass =
  'flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 text-lg font-semibold focus-visible:outline-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden'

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
      <div className="@container">{children}</div>
    </details>
  )
}

function Line({ label, amountTWD, className = '' }: { label: React.ReactNode; amountTWD: number; className?: string }) {
  return (
    <div className={`flex flex-wrap items-baseline justify-between gap-x-2.5 gap-y-1 py-[7px] ${className}`}>
      <span className="min-w-0 wrap-anywhere">{label}</span>
      <Amount className="ml-auto">{formatTWD(amountTWD)}</Amount>
    </div>
  )
}

export const callName = (personOf: PersonOf, id: string) => (personOf(id).self ? '你' : personOf(id).name)

/** How far someone is from even: to the left of the line paid less, to the right paid more. */
function Difference({ aheadTWD, scaleTWD }: { aheadTWD: number; scaleTWD: number }) {
  const width = scaleTWD > 0 ? Math.max(aheadTWD === 0 ? 0 : 1, (Math.abs(aheadTWD) / scaleTWD) * 50) : 0
  return (
    <div aria-hidden="true" data-ahead={aheadTWD} className="relative my-2 h-3 bg-line">
      <span
        className={`absolute inset-y-0 ${aheadTWD < 0 ? 'right-1/2 rounded-l-sm bg-owe' : 'left-1/2 rounded-r-sm bg-gain'}`}
        style={{ width: `${width}%` }}
      />
      <span className="absolute -inset-y-1 left-1/2 w-0.5 -translate-x-1/2 bg-ink" />
    </div>
  )
}

/** Joins the calculation, which only knows confirmed money, to what the card still asks for. */
function PendingPart({ member, className = '' }: { member: MemberBreakdown; className?: string }) {
  if (member.pendingTWD === 0) return null
  return (
    <p className={`text-base text-ink-2 ${className}`}>
      {!member.pendingIn && member.pendingTWD <= Math.abs(askedTWD(member)) ? '其中' : '有'} <Amount rem={1}>{waitingText(member)}</Amount> 等確認
    </p>
  )
}

/** Joins the exact difference to the whole amount on the card, where RepaymentMath does not. */
function RoundedPart({ member }: { member: MemberBreakdown }) {
  if (member.tailTWD === 0) return null
  const asked = askedTWD(member)
  return (
    <p className="text-base text-ink-2">
      {asked === 0 ? '是零頭，不用付也不用收' : <>取整數，{asked < 0 ? '要付' : '要收'} <Amount rem={1}>{formatTWD(asked)}</Amount></>}
    </p>
  )
}

function RepaymentMath({ member }: { member: MemberBreakdown }) {
  return (
    <div className="my-2 rounded-lg bg-accent/10 px-3.5 py-1.5">
      {repaymentTerms(member).map(({ sign, label, amountTWD }) => (
        <Line key={sign + label} label={`${sign && `${sign} `}${label}`} amountTWD={amountTWD}
          className={sign === '＝' ? 'mt-1 border-t border-accent-soft font-bold' : ''} />
      ))}
      <PendingPart member={member} className="pb-1.5 text-right" />
    </div>
  )
}

const repaid = (member: MemberBreakdown) => member.sentTWD > 0 || member.receivedTWD > 0

function MemberCalc({ member, scaleTWD, personOf }: { member: MemberBreakdown; scaleTWD: number; personOf: PersonOf }) {
  const person = personOf(member.userId)
  const ahead = paidAheadTWD(member)
  // Mine is spelled out below, under 已確認的還款
  const math = repaid(member) && !person.self
  return (
    <li className="border-t border-edge pt-3.5 pb-1.5">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[1.0625rem] font-semibold">
        <span className="flex min-w-0 items-center gap-[9px]">
          <MemberAvatar {...person} />
          <span className="min-w-0 wrap-anywhere">{callName(personOf, person.id)}</span>
        </span>
        <span className="ml-auto flex min-w-0 flex-wrap items-baseline justify-end gap-x-1.5">
          {ahead === 0 ? '剛好打平' : ahead < 0 ? '少付' : '多付'}
          {ahead !== 0 && <Amount>{formatTWD(ahead)}</Amount>}
        </span>
      </div>
      <Difference aheadTWD={ahead} scaleTWD={scaleTWD} />
      <p className="flex flex-wrap gap-x-4 text-base text-ink-2">
        <span>先付 <Amount rem={1} className="font-normal!">{formatTWD(member.paidTWD)}</Amount></span>
        <span>分攤 <Amount rem={1} className="font-normal!">{formatTWD(member.shareTWD)}</Amount></span>
      </p>
      {!repaid(member) && <RoundedPart member={member} />}
      {!repaid(member) && <PendingPart member={member} />}
      {(member.shares.length > 0 || math) && (
        <details className="group/person">
          <summary className={`${summaryClass} justify-start! gap-1! text-base! text-accent-deep`}>
            {math ? '看每筆分攤和還款' : '看每筆分攤'}
            <span className="sr-only">：{callName(personOf, person.id)}</span>
            <Chevron className="size-5! group-open/person:rotate-180" />
          </summary>
          {math && <RepaymentMath member={member} />}
          {member.shares.length > 0 && (
            <ul className="mb-2.5 bg-fill px-3 py-2 text-base">
              {member.shares.map(s => (
                <li key={s.expenseId} className="py-[7px]">
                  <Line label={s.title} amountTWD={s.shareTWD} className="py-0!" />
                  <p className="text-ink-2 wrap-anywhere">
                    {formatExpenseDate(s.paidAt)}
                    {s.currency !== 'TWD' && `，${formatAmount(s.amount, s.currency)}`}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </details>
      )}
    </li>
  )
}

/** 金額怎麼算？ First what everyone spent against their share, then what confirmed repayments made of it. */
export function CalculationSection({ breakdowns, payments, totalSpendTWD, personOf, foreignCurrency, exchangeRate }: {
  breakdowns: MemberBreakdown[]
  payments: PaymentRecord[]
  totalSpendTWD: number
  personOf: PersonOf
  foreignCurrency: Currency | null
  exchangeRate: number
}) {
  const scaleTWD = Math.max(...breakdowns.map(b => Math.abs(paidAheadTWD(b))))
  const confirmed = payments.filter(p => p.status === 'approved')
  const me = breakdowns.find(b => personOf(b.userId).self)
  return (
    <Disclosure title="金額怎麼算？">
      <h3 className="text-xl font-bold">先付與分攤</h3>
      <div className="pt-2 pb-3 text-[1.0625rem] text-ink-2 text-pretty wrap-anywhere">
        <p>全帳本消費總額 <Amount>{formatTWD(totalSpendTWD)}</Amount>。這裡只看消費，還沒算還款。</p>
        {foreignCurrency && (
          <p>1 {CURRENCIES[foreignCurrency].label}換 NT${exchangeRate.toLocaleString('zh-TW', { maximumFractionDigits: 4 })}，以下用台幣計算。</p>
        )}
      </div>
      <p aria-hidden="true" className="grid grid-cols-3 pb-1.5 text-[.9375rem] text-ink-2">
        <span>← 少付</span><span className="text-center">打平</span><span className="text-right">多付 →</span>
      </p>
      <ul>
        {breakdowns.map(b => <MemberCalc key={b.userId} member={b} scaleTWD={scaleTWD} personOf={personOf} />)}
      </ul>
      {confirmed.length > 0 && (
        <section className="border-t border-edge pt-5 pb-4 text-[1.0625rem]">
          <h3 className="pb-1 text-xl font-bold">已確認的還款</h3>
          {confirmed.map(p => (
            <div key={p.id} className="flex flex-wrap items-baseline justify-between gap-x-2.5 py-[7px]">
              <span className="min-w-0 wrap-anywhere">{callName(personOf, p.from)}{isSelfRepayment(p.from, p.to) ? '還給自己' : `已付給${callName(personOf, p.to)}`}</span>
              <Amount className="ml-auto">{formatAmount(p.amount, p.currency)}</Amount>
              {isSelfRepayment(p.from, p.to) && <span className="w-full text-base text-ink-2">{selfRepaymentNote(p.status)}</span>}
            </div>
          ))}
          {me && repaid(me) && <RepaymentMath member={me} />}
        </section>
      )}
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
              {isSelfRepayment(p.from, p.to) ? <>
                {callName(personOf, p.from)} 還給自己 {formatAmount(p.amount, p.currency)}{!p.stuck && `，${p.status === 'pending' && !personOf(p.to).self ? '還沒確認' : statusOf(p)}`}。
                <span className="block">{p.stuck ? SELF_REPAYMENT : selfRepaymentNote(p.status)}。</span>
              </> : <>
              {callName(personOf, p.from)} {p.status === 'approved' ? '已還給' : '登記還給'} {callName(personOf, p.to)}{' '}
              {formatAmount(p.amount, p.currency)}，{statusOf(p)}。
              </>}
              <span className="block text-base text-ink-2">{formatExpenseDate(p.paidAt)}</span>
            </li>
          ))}
        </ul>
      )}
    </Disclosure>
  )
}
