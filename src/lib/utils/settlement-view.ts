import type { ApprovalStatus, Currency, ExpenseKind } from '@/types/database'
import { calculateNetBalances, minimizeTransfers, type Transfer } from './balance'
import { convertToTWD, formatTWD, isRate, sumMoney, sumPendingIn, usableRate, type Money, type Waiting } from './currency'
import { countsTowardBalance, isRejected } from './expenses'
import { isSelfRepayment, isStuckToSelf, isToSelf } from './member-merge'
import { wholeNets } from './whole-amounts'

export type LedgerRecord = {
  id: string
  title: string
  amount: number
  currency: Currency
  paid_by: string
  /** Not needed for any amount */
  created_by?: string
  paid_at: string
  created_at: string
  kind: ExpenseKind
  expense_splits: { expense_id: string; user_id: string; amount: number; approval_status: ApprovalStatus }[]
}

/**
 * One "A gives B" line. `pendingTWD` is recorded but not confirmed by B: it is
 * not deducted from `amountTWD`, only from what A is still asked to pay.
 * `amountTWD` 0 = a pending payment that matches no current transfer.
 * `remainingTWD` is what A will still be asked for once B confirms, as if only
 * A's repayments were waiting. With several receivers that holds for A's total,
 * one of them may differ by NT$1; while others' repayments wait too, so may the total.
 * `overTWD`: how much more is pending than the transfer asks for, from NT$1.
 * All whole TWD, except a pending amount somebody typed with cents.
 * `pendingIn`: write that instead of `pendingTWD`, see Waiting.
 */
type Payment = Transfer & Waiting & { remainingTWD: number; overTWD: number }

/**
 * What a payment with `overTWD` does to the others, see withWaiting.
 * `waitFor`: receivers who must confirm before A is asked to pay this one.
 * `recount`: what B still gets in total will be worked out again.
 */
export type SettlementRow = Payment & { waitFor: string[]; recount: boolean }

/** One expense's share for one member; `amount`/`currency` as recorded. */
export type ShareItem = { expenseId: string; title: string; paidAt: string; shareTWD: number; amount: number; currency: Currency }

export type MemberBreakdown = {
  userId: string
  paidTWD: number
  shareTWD: number
  /** Repayments the receiver confirmed: sent by / received by this member */
  sentTWD: number
  receivedTWD: number
  /** paid − share + sent − received */
  netTWD: number
  shares: ShareItem[]
  rows: SettlementRow[]
  /** Instead of `pendingTWD`, see Waiting */
  pendingIn?: Money[]
  /** Sent (or, for someone who gets money back, received) but not confirmed; not part of the net */
  pendingTWD: number
  /** net − what the transfers ask for: cents that rounding to whole TWD left, below 0 too */
  tailTWD: number
}

export type PaymentRecord = {
  id: string; from: string; to: string; amount: number; currency: Currency; paidAt: string; status: ApprovalStatus
  /** Pending, but nobody is left who could change that (isStuckToSelf) */
  stuck?: true
}

export type SettlementView = {
  /** empty = nothing counted yet, which is not the same as settled */
  status: 'empty' | 'open' | 'meSettled' | 'allSettled'
  transfers: Transfer[]
  mine: SettlementRow[]
  others: SettlementRow[]
  /** Me first */
  breakdowns: MemberBreakdown[]
  /** Every recorded repayment; the only place that has those to oneself */
  payments: PaymentRecord[]
  totalSpendTWD: number
  /** Some expense is left out because it was refused before 0028 */
  hasExcludedExpenses: boolean
  /** The cents I am left with once settled, in words, or null when there are none */
  leftoverText: string | null
}

/** Everybody who pays one person. Money not confirmed yet is never part of `remainingTWD`. */
export type FlowGroup = { to: string; rows: SettlementRow[]; remainingTWD: number; recount: boolean } & Waiting

export type RepaymentTerm = { sign: '' | '−' | '＋' | '＝'; label: string; amountTWD: number }

const cents = (n: number) => Math.round(n * 100)
const round2 = (n: number) => Math.round(n * 100) / 100
const newestFirst = (a: { paidAt: string }, b: { paidAt: string }) => b.paidAt.localeCompare(a.paidAt)
const involves = (userId: string) => (t: Transfer) => t.from === userId || t.to === userId

/**
 * Somebody sent more than the current pairing asks for, or to somebody it does
 * not name. Once that is confirmed everybody is paired anew: the payer owes the
 * others less, so paying them now could mean paying twice, and whoever got the
 * money (or is owed some and sent it) has another total.
 */
function withWaiting(rows: Payment[]): SettlementRow[] {
  const over = rows.filter(r => r.overTWD > 0)
  return rows.map(r => ({
    ...r,
    waitFor: r.remainingTWD > 0 ? over.filter(o => o.from === r.from).map(o => o.to) : [],
    recount: over.some(o => o.to === r.to || o.from === r.to),
  }))
}

/**
 * Everything the balance page shows, and whether the ledger page says settled,
 * derived from one list of transfers. Who counts (countsTowardBalance) and who
 * pays whom (minimizeTransfers) are decided there, and what is asked is whole
 * TWD (wholeNets); this arranges their result. Nets stay exact.
 *
 * Equal balances are paired in the order of the records and their splits, so
 * both are sorted here: the pages load them differently but must pair alike.
 *
 * A repayment to oneself moves no money, but its owner would count as somebody
 * who repaid and come earlier in that order, which can move NT$1 between the
 * others. So it is left out of everything but `payments`, whatever its state.
 */
export function buildSettlementView({ records: queried, memberIds, meId, exchangeRate: storedRate, gone = [] }: {
  records: LedgerRecord[]
  memberIds: string[]
  meId: string
  /** null = TWD-only ledger. Not needed here: what matters is the currency of each record. */
  foreignCurrency: Currency | null
  exchangeRate: number | null
  /** goneIds of the members. Changes no amount, only whether a repayment to oneself still waits for somebody */
  gone?: string[]
}): SettlementView {
  // Compared with NaN every balance looks settled: rather no page than that one
  if (queried.some(r => ![r.amount, ...r.expense_splits.map(sp => sp.amount)].every(Number.isFinite))) {
    throw new Error('Unreadable amount in the ledger')
  }
  const exchangeRate = usableRate(storedRate)
  const recorded = queried
    .map(r => ({ ...r, expense_splits: [...r.expense_splits].sort((a, b) => a.user_id.localeCompare(b.user_id)) }))
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
  const records = recorded.filter(r => !isToSelf(r))
  const twd = (amount: number, currency: Currency) => convertToTWD(amount, currency, exchangeRate)

  const counted = records.filter(countsTowardBalance)
  const net = calculateNetBalances(counted, counted.flatMap(r => r.expense_splits), exchangeRate)
  const centsOf = (kind: ExpenseKind) => {
    const own = counted.filter(r => r.kind === kind)
    return new Map(calculateNetBalances(own, own.flatMap(r => r.expense_splits), exchangeRate).map(n => [n.userId, cents(n.netTWD)]))
  }
  const [spent, repaid] = [centsOf('expense'), centsOf('settlement')]
  // Foreign amounts counted 1:1 say nothing about what is small: exact then, next to the warning
  const exact = !isRate(storedRate) && records.some(r => r.currency !== 'TWD' && !isRejected(r.expense_splits))
  const asked = exact ? null : wholeNets(spent, repaid)
  const transfers = minimizeTransfers(asked ? net.map(n => ({ ...n, netTWD: asked.get(n.userId)! })) : net)

  const payments = recorded
    .filter(r => r.kind === 'settlement' && r.expense_splits.length > 0)
    .map(r => ({
      id: r.id, from: r.paid_by, to: r.expense_splits[0].user_id,
      amount: r.amount, currency: r.currency, paidAt: r.paid_at,
      status: r.expense_splits[0].approval_status,
      ...(isStuckToSelf(r, gone) && { stuck: true as const }),
    }))
    .sort(newestFirst)

  const pending = new Map<string, Transfer & { foreignTWD: number; recorded: Money[] }>()
  for (const p of payments) {
    if (p.status !== 'pending' || isSelfRepayment(p.from, p.to)) continue
    const key = `${p.from}>${p.to}`
    const earlier = pending.get(key)
    const amountTWD = twd(p.amount, p.currency)
    pending.set(key, {
      from: p.from, to: p.to,
      amountTWD: round2((earlier?.amountTWD ?? 0) + amountTWD),
      foreignTWD: round2((earlier?.foreignTWD ?? 0) + (p.currency === 'TWD' ? 0 : amountTWD)),
      recorded: [...(earlier?.recorded ?? []), { amount: p.amount, currency: p.currency }],
    })
  }
  const paymentOf = (t: Transfer): Payment => {
    const sent = pending.get(`${t.from}>${t.to}`)
    if (!sent) return { ...t, pendingTWD: 0, remainingTWD: t.amountTWD, overTWD: 0 }
    const gap = round2(t.amountTWD - sent.amountTWD)
    if (exact) {
      return {
        ...t, pendingTWD: sent.amountTWD, remainingTWD: Math.max(0, gap), overTWD: Math.max(0, -gap),
        ...(sent.foreignTWD !== 0 && { pendingIn: sumMoney(sent.recorded) }),
      }
    }
    return {
      ...t,
      // A converted amount is shown whole as well, but never as nothing
      pendingTWD: round2(sent.amountTWD - sent.foreignTWD + (Math.round(sent.foreignTWD) || sent.foreignTWD)),
      remainingTWD: Math.max(0, Math.round(gap)),
      overTWD: gap <= -1 ? Math.round(-gap) : 0,
    }
  }
  /** What this payer is still asked for in all once their own pending repayments are confirmed; those of others are left out. */
  const owedAfter = (userId: string) => {
    const after = new Map(repaid)
    for (const p of pending.values()) {
      if (p.from !== userId) continue
      after.set(p.from, (after.get(p.from) ?? 0) + cents(p.amountTWD))
      after.set(p.to, (after.get(p.to) ?? 0) - cents(p.amountTWD))
    }
    return Math.max(0, -(wholeNets(spent, after).get(userId) ?? 0))
  }
  const matched = transfers.map(paymentOf)
  for (const { from, to } of pending.values()) {
    if (!transfers.some(t => t.from === from && t.to === to)) matched.push(paymentOf({ from, to, amountTWD: 0 }))
  }
  if (!exact) {
    for (const payer of new Set([...pending.values()].map(p => p.from))) {
      const own = matched.filter(r => r.from === payer)
      // Paid too much somewhere: everybody is paired anew then, see withWaiting
      if (own.some(r => r.overTWD > 0) || own.every(r => r.amountTWD === 0)) continue
      let change = owedAfter(payer) - own.reduce((sum, r) => sum + r.remainingTWD, 0)
      for (const row of [...own].sort((a, b) => b.pendingTWD - a.pendingTWD)) {
        const remaining = Math.max(0, row.remainingTWD + change)
        change -= remaining - row.remainingTWD
        row.remainingTWD = remaining
      }
    }
  }
  const rows = withWaiting(matched)

  const breakdownOf = (userId: string): MemberBreakdown => {
    const sum = (kind: ExpenseKind, side: 'paid' | 'split') => round2(
      counted.filter(r => r.kind === kind).reduce((total, r) => total + (side === 'paid'
        ? (r.paid_by === userId ? twd(r.amount, r.currency) : 0)
        : r.expense_splits.reduce((s, sp) => s + (sp.user_id === userId ? twd(sp.amount, r.currency) : 0), 0)
      ), 0),
    )
    const paidTWD = sum('expense', 'paid')
    const shareTWD = sum('expense', 'split')
    const sentTWD = sum('settlement', 'paid')
    const receivedTWD = sum('settlement', 'split')
    const netTWD = round2(paidTWD - shareTWD + sentTWD - receivedTWD)
    const askedTWD = transfers.reduce((s, t) => s + (t.to === userId ? t.amountTWD : 0) - (t.from === userId ? t.amountTWD : 0), 0)
    const waiting = rows.filter(r => ((askedTWD || netTWD) > 0 ? r.to : r.from) === userId)
    return {
      userId, paidTWD, shareTWD, sentTWD, receivedTWD, netTWD,
      shares: counted
        .filter(r => r.kind === 'expense')
        .flatMap(r => r.expense_splits
          .filter(s => s.user_id === userId && s.amount > 0)
          .map(s => ({
            expenseId: r.id, title: r.title, paidAt: r.paid_at,
            shareTWD: twd(s.amount, r.currency), amount: s.amount, currency: r.currency,
          })))
        .sort(newestFirst),
      rows: rows.filter(r => r.amountTWD > 0 && involves(userId)(r)),
      pendingTWD: round2(waiting.reduce((s, r) => s + r.pendingTWD, 0)),
      ...sumPendingIn(waiting),
      tailTWD: round2(netTWD - askedTWD),
    }
  }

  // Anyone with a balance is listed even if they are no longer a member, so the nets still add up to 0.
  const userIds = [...new Set([meId, ...memberIds, ...net.map(n => n.userId)])]
  const spend = counted.filter(r => r.kind === 'expense')
  const mine = rows.filter(involves(meId))
  const breakdowns = userIds.map(breakdownOf)
  const repaidInForeign = payments.some(p => p.status === 'approved' && p.currency !== 'TWD' && (p.from === meId) !== (p.to === meId))

  return {
    status: rows.length > 0 ? (mine.length > 0 ? 'open' : 'meSettled') : spend.length > 0 ? 'allSettled' : 'empty',
    transfers,
    mine,
    others: rows.filter(r => !involves(meId)(r)),
    breakdowns,
    payments,
    totalSpendTWD: round2(spend.reduce((s, r) => s + twd(r.amount, r.currency), 0)),
    hasExcludedExpenses: records.some(r => r.kind === 'expense' && isRejected(r.expense_splits)),
    leftoverText: mine.length === 0 && (spend.length > 0 || rows.length > 0) ? leftoverText(breakdowns[0], breakdowns.length, repaidInForeign) : null,
  }
}

/**
 * Worded for whoever is reading: the one short of money is told so, not "nothing
 * to pay". Which repayment left it is only certain between two people who repaid
 * in one direction; otherwise the text names no direction.
 */
function leftoverText({ netTWD, sentTWD, receivedTWD }: MemberBreakdown, people: number, repaidInForeign: boolean): string | null {
  if (netTWD === 0) return null
  const amount = formatTWD(netTWD)
  if (!repaidInForeign) return `剩下 ${amount}，是取整數的零頭，不用處理`
  if (people !== 2 || (sentTWD > 0) === (receivedTWD > 0)) return `剩下 ${amount}，是換算零頭，不用處理`
  if (netTWD > 0) return `${sentTWD > receivedTWD ? '多付' : '少收'} ${amount}，是換算零頭`
  return receivedTWD > sentTWD ? `多收 ${amount}，是換算零頭` : `零頭 ${amount}，不用再付`
}

/** How many repayments to oneself still wait: for me, and for others. They hold up nothing, but can be answered. */
export function selfWaiting(payments: PaymentRecord[], meId: string): { mine: number; others: number } {
  const waiting = payments.filter(p => p.status === 'pending' && !p.stuck && isSelfRepayment(p.from, p.to))
  const mine = waiting.filter(p => p.to === meId).length
  return { mine, others: waiting.length - mine }
}

/** 全員流向: one group per receiver, mine first, then the largest. */
export function flowGroups(rows: SettlementRow[], meId: string): FlowGroup[] {
  const sum = (list: SettlementRow[], key: 'remainingTWD' | 'pendingTWD') => round2(list.reduce((s, r) => s + r[key], 0))
  const size = (g: FlowGroup) => g.remainingTWD + g.pendingTWD
  const isMine = (list: SettlementRow[]) => Number(list.some(involves(meId)))
  return [...new Set(rows.map(r => r.to))]
    .map(to => {
      const own = rows.filter(r => r.to === to)
        .sort((a, b) => Number(b.from === meId) - Number(a.from === meId) || b.remainingTWD - a.remainingTWD || b.pendingTWD - a.pendingTWD)
      return { to, rows: own, remainingTWD: sum(own, 'remainingTWD'), pendingTWD: sum(own, 'pendingTWD'), ...sumPendingIn(own), recount: own.some(r => r.recount) }
    })
    .sort((a, b) => isMine(b.rows) - isMine(a.rows) || size(b) - size(a))
}

/** What someone paid up front beyond their share (below 0: less than it), before any repayment. */
export const paidAheadTWD = (b: MemberBreakdown): number => round2(b.paidTWD - b.shareTWD)

/** What the transfers ask of someone (below 0) or bring them. */
export const askedTWD = (b: MemberBreakdown): number => round2(b.netTWD - b.tailTWD)

/**
 * From that difference to what is left after confirmed repayments, e.g.
 * 原本少付 2,000 − 已還 800 ＝ 還要付 1,200. Told from the side the person started
 * on, so an ordinary repayment is always a subtraction. Ends at the whole amount
 * asked for; cents nobody is asked for any more are named as such.
 */
export function repaymentTerms(b: MemberBreakdown): RepaymentTerm[] {
  const ahead = paidAheadTWD(b)
  const debtor = ahead < 0 || (ahead === 0 && b.netTWD < 0)
  const asked = askedTWD(b)
  const onlyLeftover = b.netTWD !== 0 && asked === 0
  const rounding = onlyLeftover ? 0 : debtor ? b.tailTWD : -b.tailTWD
  return [
    { sign: '', label: ahead === 0 ? '原本打平' : debtor ? '原本少付' : '原本多付', amountTWD: Math.abs(ahead) },
    ...(b.sentTWD > 0 ? [{ sign: debtor ? '−' as const : '＋' as const, label: debtor ? '已還' : '還給別人', amountTWD: b.sentTWD }] : []),
    ...(b.receivedTWD > 0 ? [{ sign: debtor ? '＋' as const : '−' as const, label: '已收到還款', amountTWD: b.receivedTWD }] : []),
    ...(rounding ? [{ sign: rounding > 0 ? '＋' as const : '−' as const, label: '取整數', amountTWD: Math.abs(rounding) }] : []),
    {
      sign: '＝', amountTWD: Math.abs(onlyLeftover ? b.netTWD : asked),
      label: b.netTWD === 0 ? '剛好打平' : onlyLeftover ? '零頭，不用給' : asked < 0 ? '還要付' : '還能收回',
    },
  ]
}
