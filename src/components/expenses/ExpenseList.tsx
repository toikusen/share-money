'use client'

import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Amount } from '@/components/Amount'
import { DailySpendChart } from '@/components/expenses/DailySpendChart'
import { ExpenseDetailModal } from '@/components/expenses/ExpenseDetailModal'
import { ExpenseForm, type ExpenseFormValues } from '@/components/expenses/ExpenseForm'
import { useWrite } from '@/lib/use-write'
import { write } from '@/lib/write'
import { readLedgerView, saveLedgerView, useLedgerView, type LedgerView } from '@/lib/ledger-view'
import { formatAmount } from '@/lib/utils/currency'
import { buildDailyChart, countsAsSpend, sumSpend, UNKNOWN_AMOUNT } from '@/lib/utils/daily-spend'
import { dayKey, formatExpenseDateTime, formatExpenseTime, groupByPaidDate, longDay } from '@/lib/utils/datetime'
import { countsTowardBalance, isRejected, isSettlementConfirmed, myInvolvement } from '@/lib/utils/expenses'
import { goneIds, isSelfRepayment, isStuckToSelf, SELF_REPAYMENT, selfRepaymentNote } from '@/lib/utils/member-merge'
import type { ApprovalStatus, Currency, ExpenseKind } from '@/types/database'

type MemberProfile = { id: string; display_name: string; created_at: string; offline_trip_id?: string | null; deleted_at?: string | null }

export type ExpenseDisplayRow = {
  id: string
  title: string
  amount: number
  currency: Currency
  paid_by: string
  created_by: string
  paid_at: string
  note: string | null
  kind: ExpenseKind
  version: number
  expense_splits: Array<{ user_id: string; amount: number; approval_status: ApprovalStatus }>
  payer: MemberProfile | null
}

type Props = {
  tripId: string
  expenses: ExpenseDisplayRow[]
  members: MemberProfile[]
  currentUserId: string
  /** null = 純 TWD 帳本 */
  exchangeRate: number | null
  foreignCurrency: Currency | null
  /** Both null: no chart and no groups, one list from new to old */
  startDate: string | null
  endDate: string | null
  /** The iPhone app neither records nor confirms repayments, so it does not remove them either */
  keepRepayments?: boolean
}

// Device time zone never changes within a session; nothing to subscribe to.
const subscribeNoop = () => () => {}

const badgeClass = 'rounded px-1.5 py-0.5 text-sm font-semibold'
const rowClass =
  'flex w-full min-h-11 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 rounded-lg py-2.5 text-left focus-visible:outline-2 focus-visible:outline-accent'

function Chevron({ open }: { open: boolean }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"
      className={`size-5 shrink-0 text-ink-2 transition-transform ${open ? '' : '-rotate-90'}`}>
      <path d="M6 9l6 6 6-6" />
    </svg>
  )
}

/** 費用明細: total, daily chart, the expenses by day, and repayments in a list of their own. */
export function ExpenseList({ tripId, expenses, members, currentUserId, exchangeRate, foreignCurrency, startDate, endDate, keepRepayments = false }: Props) {
  // The server renders in Asia/Taipei (undefined); in the browser days and
  // times follow the device, so they match what people typed.
  const timeZone = useSyncExternalStore(
    subscribeNoop,
    () => Intl.DateTimeFormat().resolvedOptions().timeZone,
    () => undefined,
  )
  const ready = useSyncExternalStore(subscribeNoop, () => true, () => false)
  const today = dayKey(new Date(), timeZone)

  const nameOf = (userId?: string) => userId === currentUserId ? '你' : members.find(m => m.id === userId)?.display_name ?? '成員'
  const isOffline = (userId?: string) => !!members.find(m => m.id === userId)?.offline_trip_id
  // A confirmed settlement is locked — unless a party is offline (one-sided record, must stay fixable).
  const settlementLocked = (e: ExpenseDisplayRow) =>
    e.kind === 'settlement' && isSettlementConfirmed(e.expense_splits)
    && !isOffline(e.paid_by) && !isOffline(e.expense_splits[0]?.user_id)

  // ---------- What is listed ----------

  const view = useLedgerView(tripId)
  const spending = expenses.filter(e => e.kind === 'expense')
  const mine = (e: ExpenseDisplayRow) => myInvolvement(e, currentUserId)
  const mySpending = spending.filter(e => mine(e).related)
  const [plainTab, setPlainTab] = useState<LedgerView['tab']>('all')
  const tab = view?.tab ?? plainTab
  const visible = tab === 'mine' ? mySpending : spending
  const settlements = expenses.filter(e => e.kind === 'settlement' && (tab === 'all' || mine(e).related))
  const gone = goneIds(members)
  const pending = settlements.filter(e => !isSettlementConfirmed(e.expense_splits) && !isRejected(e.expense_splits) && !isStuckToSelf(e, gone))
  const handled = settlements.filter(e => !pending.includes(e))

  const total = sumSpend(spending, exchangeRate)
  const myPaid = sumSpend(mySpending.filter(e => mine(e).paid), exchangeRate, true)
  const myShare = sumSpend(mySpending.map(e => ({ ...e, amount: mine(e).share })), exchangeRate, true)

  // ---------- Which day ----------

  const hasDates = !!(startDate || endDate)
  const chart = buildDailyChart({ records: spending, startDate, endDate, rate: exchangeRate, today, timeZone, keep: view?.day })
  const drawn = chart !== null && chart !== 'error' ? chart : null
  const groups = groupByPaidDate(visible, timeZone)
  const startDay = drawn?.defaultDay ?? groups[0]?.date ?? null
  const day = view?.day ?? startDay
  const openDays = view?.open ?? (startDay ? [startDay] : [])
  // The picked day comes first, also when nothing was spent on it
  const shownGroups = drawn && day
    ? [groups.find(g => g.date === day) ?? { date: day, items: [] }, ...groups.filter(g => g.date !== day)]
    : groups

  // From the first look on the day is fixed: somebody else's changes may move
  // the peak, but not what this person is looking at.
  const pinned = useRef(false)
  useLayoutEffect(() => {
    if (!ready || pinned.current || !hasDates || !startDay || spending.length === 0) return
    pinned.current = true
    if (readLedgerView(tripId)?.today === today) return
    saveLedgerView({ tripId, today, day: startDay, open: [startDay], tab, rail: null })
  }, [ready, hasDates, startDay, spending.length, tripId, today, tab])

  const update = (patch: Partial<LedgerView>) => {
    const base = readLedgerView(tripId) ?? (day ? { tripId, today, day, open: openDays, tab, rail: null } : null)
    if (base) saveLedgerView({ ...base, ...patch })
  }
  const firstGroup = useRef<HTMLDivElement>(null)
  function selectDay(key: string) {
    update({ day: key, open: [...new Set([...openDays, key])] })
    // With large text the details can be below the screen
    requestAnimationFrame(() => firstGroup.current?.scrollIntoView({
      block: 'nearest', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
    }))
  }
  const toggleDay = (key: string) =>
    update({ open: openDays.includes(key) ? openDays.filter(d => d !== key) : [...openDays, key] })
  const switchTab = (next: LedgerView['tab']) => { setPlainTab(next); if (view) update({ tab: next }) }

  // ---------- Details, edit ----------

  const [dialog, setDialog] = useState<{ id: string; edit?: ExpenseDisplayRow } | null>(null)
  const opener = useRef<HTMLElement | null>(null)
  const current = dialog ? expenses.find(e => e.id === dialog.id) ?? null : null
  // As it was when the form was opened: what is typed belongs to that, whatever
  // a refresh brings, and stays when the expense is deleted meanwhile.
  const editing = dialog?.edit
  function openDetails(id: string, button: HTMLElement) {
    opener.current = button
    setDialog({ id })
  }
  function closeDialog() {
    setDialog(null)
    // Back to the same row, without moving the page
    requestAnimationFrame(() => { if (opener.current?.isConnected) opener.current.focus({ preventScroll: true }) })
  }

  /** null = it waits, but for nobody */
  const settlementStatus = (e: ExpenseDisplayRow) =>
    isStuckToSelf(e, gone) ? null : isRejected(e.expense_splits) ? '已拒絕，不計入'
      : isSettlementConfirmed(e.expense_splits) ? '已確認'
        : `等${nameOf(e.expense_splits[0]?.user_id)}確認`

  // ---------- Rows ----------

  const expenseRow = (e: ExpenseDisplayRow) => {
    const counts = countsTowardBalance(e)
    const { paid, share } = mine(e)
    return (
      <li key={e.id} className="border-b border-edge last:border-b-0">
        <button type="button" data-expense={e.id} onClick={event => openDetails(e.id, event.currentTarget)} className={rowClass}>
          <span className="min-w-0 wrap-anywhere text-[1.0625rem] font-semibold text-ink">{e.title}</span>
          <Amount share={95} className={`ml-auto ${counts ? 'text-ink' : 'text-ink-3 line-through'}`}>{formatAmount(e.amount, e.currency)}</Amount>
          <span className="flex w-full flex-wrap items-baseline gap-x-3 gap-y-0.5 text-[.9375rem] text-ink-2">
            <time suppressHydrationWarning dateTime={e.paid_at} title={formatExpenseDateTime(e.paid_at, timeZone)}>
              {hasDates ? formatExpenseTime(e.paid_at, timeZone) : formatExpenseDateTime(e.paid_at, timeZone)}
            </time>
            <span className="min-w-0 wrap-anywhere">{e.paid_by === currentUserId ? '你' : e.payer?.display_name ?? nameOf(e.paid_by)} 付</span>
            {!counts && (
              <span className={`${badgeClass} bg-owe/10 text-owe`}>{isRejected(e.expense_splits) ? '曾被拒絕，不計入' : '不計入'}</span>
            )}
            {tab === 'mine' && counts && (
              <span className={`ml-auto font-mono font-semibold tabular-nums ${paid ? 'text-gain' : ''}`}>
                {paid ? `你墊 +${formatAmount(e.amount - share, e.currency)}` : `你攤 ${formatAmount(share, e.currency)}`}
              </span>
            )}
          </span>
        </button>
      </li>
    )
  }

  const settlementRow = (e: ExpenseDisplayRow) => {
    const counts = countsTowardBalance(e)
    const refused = isRejected(e.expense_splits)
    const [receiver] = e.expense_splits
    const self = isSelfRepayment(e.paid_by, receiver?.user_id)
    const status = settlementStatus(e)
    return (
      <li key={e.id} className="border-b border-edge last:border-b-0">
        <button type="button" data-expense={e.id} onClick={event => openDetails(e.id, event.currentTarget)} className={rowClass}>
          <span className="min-w-0 wrap-anywhere text-[1.0625rem] font-semibold text-ink">
            {nameOf(e.paid_by)}還給{self ? '自己' : nameOf(receiver?.user_id)}
          </span>
          <Amount share={95} className={`ml-auto ${refused ? 'text-ink-3 line-through' : 'text-ink'}`}>{formatAmount(e.amount, e.currency)}</Amount>
          <span className="flex w-full flex-wrap items-baseline gap-x-3 gap-y-0.5 text-[.9375rem] text-ink-2">
            <time suppressHydrationWarning dateTime={e.paid_at}>{formatExpenseDateTime(e.paid_at, timeZone)}</time>
            {status && <span className={counts ? '' : `${badgeClass} ${refused ? 'bg-owe/10 text-owe' : 'bg-amber-500/15 text-amber-800'}`}>{status}</span>}
            {self && <span className="w-full">{status ? selfRepaymentNote(receiver.approval_status) : SELF_REPAYMENT}</span>}
          </span>
        </button>
      </li>
    )
  }

  const dayGroup = ({ date, items }: { date: string; items: ExpenseDisplayRow[] }, index: number) => {
    const open = openDays.includes(date)
    const counted = items.filter(countsAsSpend)
    const sum = sumSpend(items, exchangeRate)
    return (
      <div key={date} data-group={date} ref={index === 0 ? firstGroup : undefined}
        className="scroll-mt-4 scroll-mb-[calc(var(--dock-height,0px)+1rem)] border-b border-edge">
        <button
          type="button"
          suppressHydrationWarning
          onClick={() => toggleDay(date)}
          aria-expanded={open}
          className="flex w-full min-h-11 flex-wrap items-center gap-x-2 rounded-lg py-2.5 text-left focus-visible:outline-2 focus-visible:outline-accent"
        >
          <span suppressHydrationWarning className="font-semibold text-ink">{date === today && '今天 '}{longDay(date, today)}</span>
          <span className="text-[.9375rem] text-ink-2">
            {items.length} 筆{counted.length < items.length && `，${items.length - counted.length} 筆不計入`}
          </span>
          <span className="ml-auto flex min-w-0 items-center gap-2">
            {counted.length > 0 && (
              <Amount className="text-ink">{sum?.text ?? UNKNOWN_AMOUNT}</Amount>
            )}
            <Chevron open={open} />
          </span>
        </button>
        {open && (items.length > 0
          ? <ul>{items.map(expenseRow)}</ul>
          : <p className="pb-3 text-[.9375rem] text-ink-2">{tab === 'mine' ? '這天沒有與你相關的費用' : '這天沒有費用'}</p>)}
      </div>
    )
  }

  return (
    <>
    <section className="@container">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 pt-2.5">
        <h2 className="text-lg font-bold text-ink">費用明細</h2>
        {spending.length > 0 && (
          <p className="ml-auto min-w-0 wrap-anywhere text-base font-semibold text-ink">
            合計 <Amount rem={1}>{total?.text ?? UNKNOWN_AMOUNT}</Amount>
          </p>
        )}
      </div>

      {drawn && day && (
        <DailySpendChart tripId={tripId} chart={drawn} selected={day} today={today} ready={ready} onSelect={selectDay} />
      )}
      {chart === 'error' && (
        <p role="alert" className="my-2 rounded-xl bg-owe/5 px-3.5 py-3 text-ink text-pretty">每日支出算不出來，所以先不畫圖。請到「設定」檢查匯率。</p>
      )}
      <p role="status" className="sr-only">{drawn && view && `已選 ${longDay(view.day, today)}`}</p>

      {expenses.length > 0 && (
        <>
          <div className="flex flex-wrap gap-x-5 border-b border-edge">
            {([['all', `全部 ${spending.length}`], ['mine', `與我相關 ${mySpending.length}`]] as const).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                onClick={() => switchTab(mode)}
                aria-pressed={tab === mode}
                className={`-mb-px min-h-11 min-w-11 border-b-[3px] text-base font-semibold focus-visible:outline-2 focus-visible:outline-accent ${
                  tab === mode ? 'border-accent text-accent-deep' : 'border-transparent text-ink-2'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          {tab === 'mine' && mySpending.length > 0 && (
            <p className="flex flex-wrap gap-x-4 border-b border-edge py-2 text-[.9375rem] text-ink-2">
              <span>你墊付 <Amount rem={.9375} className="font-normal!">{myPaid?.text ?? UNKNOWN_AMOUNT}</Amount></span>
              <span>應攤 <Amount rem={.9375} className="font-normal!">{myShare?.text ?? UNKNOWN_AMOUNT}</Amount></span>
            </p>
          )}
        </>
      )}

      {spending.length === 0
        ? <p className="py-10 text-center text-base text-ink-2">還沒有費用，點「記一筆」開始</p>
        : visible.length === 0
          ? <p className="py-8 text-center text-base text-ink-2">沒有與你相關的費用</p>
          : hasDates
            ? shownGroups.map(dayGroup)
            : <ul>{visible.map(expenseRow)}</ul>}

      {settlements.length > 0 && (
        <section aria-labelledby="repayments" className="pt-5">
          <h2 id="repayments" className="text-lg font-bold text-ink">
            還款紀錄 <span className="text-[.9375rem] font-normal text-ink-2">{settlements.length} 筆，不算在消費裡</span>
          </h2>
          {pending.length > 0 && <ul className="border-b border-edge">{pending.map(settlementRow)}</ul>}
          {handled.length > 0 && (
            <details className="group/handled border-b border-edge">
              <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between py-2.5 font-semibold text-accent-deep focus-visible:outline-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden">
                已處理 {handled.length} 筆
                <span className="-rotate-90 group-open/handled:rotate-0"><Chevron open /></span>
              </summary>
              <ul>{handled.map(settlementRow)}</ul>
            </details>
          )}
        </section>
      )}

    </section>
      {/* Outside the size container: there position: fixed would not mean the screen */}
      {current && !editing && (
        <ExpenseDetailModal
          tripId={tripId}
          expense={current}
          members={members}
          currentUserId={currentUserId}
          timeZone={timeZone}
          status={current.kind === 'settlement' ? settlementStatus(current) : countsTowardBalance(current) ? null : '不計入結算和合計'}
          onEdit={current.created_by === currentUserId && current.kind === 'expense' ? () => setDialog({ id: current.id, edit: current }) : null}
          canDelete={current.created_by === currentUserId && !settlementLocked(current) && !(keepRepayments && current.kind === 'settlement')}
          onClose={closeDialog}
        />
      )}
      {editing && (
        <EditExpense
          key={editing.id}
          heading="編輯費用"
          submitLabel="儲存變更"
          pendingLabel="儲存中..."
          members={members}
          currentUserId={currentUserId}
          foreignCurrency={foreignCurrency}
          initial={{
            title: editing.title,
            amount: editing.amount,
            currency: editing.currency,
            paidBy: editing.paid_by,
            paidAt: editing.paid_at,
            note: editing.note ?? '',
            splits: editing.expense_splits.map(s => ({ user_id: s.user_id, amount: s.amount })),
          }}
          version={editing.version}
          save={(values, attempt) => write('updateExpense', { ...attempt, expenseId: editing.id, tripId, ...values })}
          onClose={closeDialog}
        />
      )}
    </>
  )
}

type FormProps = Omit<React.ComponentProps<typeof ExpenseForm>, 'busy' | 'trouble' | 'onTrouble' | 'onSubmit' | 'checkMembers'>

/** What tells the server which request is older: see save_expense (0035). */
type Attempt = { requestId: string; version: number; earlier: string[] }

function EditExpense({ save, version, ...props }: FormProps & { version: number; save: (values: ExpenseFormValues, attempt: Attempt) => Promise<object> }) {
  const { run, busy, trouble, setTrouble } = useWrite()
  const attempt = useRef<Attempt>({ requestId: '', version, earlier: [] })
  const lastSent = useRef('')

  async function send(values: ExpenseFormValues) {
    const { requestId, earlier } = attempt.current
    const sent = JSON.stringify(values)
    // The same again keeps its number, so that it is known to be saved already.
    if (!requestId || sent !== lastSent.current) {
      attempt.current = { ...attempt.current, requestId: crypto.randomUUID(), earlier: requestId ? [...earlier, requestId] : earlier }
      lastSent.current = sent
    }
    const reply = await save(values, attempt.current)
    // Refused because of something newer. The user now knows what that is, so
    // sending again is a new request that starts from there.
    if ('version' in reply && typeof reply.version === 'number') attempt.current = { requestId: '', version: reply.version, earlier: [] }
    return reply
  }

  return <ExpenseForm {...props} checkMembers busy={busy} trouble={trouble} onTrouble={setTrouble} onSubmit={values => void run(() => send(values), props.onClose)} />
}
