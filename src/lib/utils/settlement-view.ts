import type { ApprovalStatus, Currency, ExpenseKind } from '@/types/database'
import { calculateNetBalances, minimizeTransfers, type Transfer } from './balance'
import { convertToTWD, formatTWD, leftoverLimit, usableRate } from './currency'
import { countsTowardBalance, isRejected } from './expenses'

export type LedgerRecord = {
  id: string
  title: string
  amount: number
  currency: Currency
  paid_by: string
  paid_at: string
  created_at: string
  kind: ExpenseKind
  expense_splits: { expense_id: string; user_id: string; amount: number; approval_status: ApprovalStatus }[]
}

/**
 * One "A gives B" line. `pendingTWD` is recorded but not confirmed by B: it is
 * not deducted from `amountTWD`, only from what A is still asked to pay.
 * `amountTWD` 0 = a pending payment that matches no current transfer.
 * `overTWD`: how much more is pending than the transfer asks for.
 * Conversion leftovers (leftoverLimit) count as neither remaining nor over.
 */
type Payment = Transfer & { pendingTWD: number; remainingTWD: number; overTWD: number }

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
  /** Sent (or, for someone who gets money back, received) but not confirmed; not part of the net */
  pendingTWD: number
  /** Part of the net no transfer covers: what currency conversion left over */
  tailTWD: number
}

export type PaymentRecord = { id: string; from: string; to: string; amount: number; currency: Currency; paidAt: string; status: ApprovalStatus }

export type SettlementView = {
  /** empty = nothing counted yet, which is not the same as settled */
  status: 'empty' | 'open' | 'meSettled' | 'allSettled'
  transfers: Transfer[]
  mine: SettlementRow[]
  others: SettlementRow[]
  /** Me first */
  breakdowns: MemberBreakdown[]
  payments: PaymentRecord[]
  totalSpendTWD: number
  /** Some expense is left out because it was refused before 0028 */
  hasExcludedExpenses: boolean
  /** My conversion leftover in words, or null when there is none to mention */
  leftoverText: string | null
}

/** Everybody who pays one person. Money not confirmed yet is never part of `remainingTWD`. */
export type FlowGroup = { to: string; rows: SettlementRow[]; remainingTWD: number; pendingTWD: number; recount: boolean }

export type RepaymentTerm = { sign: '' | '−' | '＋' | '＝'; label: string; amountTWD: number }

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
 * pays whom (minimizeTransfers) are decided there; this arranges their result
 * and leaves out transfers that are only a conversion leftover. Nets stay exact.
 *
 * Equal balances are paired in the order of the records and their splits, so
 * both are sorted here: the pages load them differently but must pair alike.
 */
export function buildSettlementView({ records: queried, memberIds, meId, foreignCurrency, exchangeRate: storedRate }: {
  records: LedgerRecord[]
  memberIds: string[]
  meId: string
  /** null = TWD-only ledger */
  foreignCurrency: Currency | null
  exchangeRate: number | null
}): SettlementView {
  // Compared with NaN every balance looks settled: rather no page than that one
  if (queried.some(r => ![r.amount, ...r.expense_splits.map(sp => sp.amount)].every(Number.isFinite))) {
    throw new Error('Unreadable amount in the ledger')
  }
  const exchangeRate = usableRate(storedRate)
  const limit = leftoverLimit(foreignCurrency, storedRate)
  const records = queried
    .map(r => ({ ...r, expense_splits: [...r.expense_splits].sort((a, b) => a.user_id.localeCompare(b.user_id)) }))
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
  const twd = (amount: number, currency: Currency) => convertToTWD(amount, currency, exchangeRate)

  const counted = records.filter(countsTowardBalance)
  const net = calculateNetBalances(counted, counted.flatMap(r => r.expense_splits), exchangeRate)
  const allTransfers = minimizeTransfers(net)

  // Only people who sent or received a confirmed foreign repayment can have a leftover.
  const repaidInForeign = new Set(counted
    .filter(r => r.kind === 'settlement' && r.currency !== 'TWD')
    .flatMap(r => [r.paid_by, ...r.expense_splits.map(s => s.user_id)]))
  const mayHaveLeftover = (t: Transfer) => repaidInForeign.has(t.from) || repaidInForeign.has(t.to)
  const isLeftover = (t: Transfer) => t.amountTWD < limit && mayHaveLeftover(t)
  const transfers = allTransfers.filter(t => !isLeftover(t))

  const payments = records
    .filter(r => r.kind === 'settlement' && r.expense_splits.length > 0)
    .map(r => ({
      id: r.id, from: r.paid_by, to: r.expense_splits[0].user_id,
      amount: r.amount, currency: r.currency, paidAt: r.paid_at,
      status: r.expense_splits[0].approval_status,
    }))
    .sort(newestFirst)

  const pending = new Map<string, Transfer & { foreign: boolean }>()
  for (const p of payments) {
    if (p.status !== 'pending') continue
    const key = `${p.from}>${p.to}`
    const earlier = pending.get(key)
    pending.set(key, {
      from: p.from, to: p.to,
      amountTWD: round2((earlier?.amountTWD ?? 0) + twd(p.amount, p.currency)),
      foreign: earlier?.foreign || p.currency !== 'TWD',
    })
  }
  const matched: Payment[] = allTransfers.flatMap(t => {
    const key = `${t.from}>${t.to}`
    const sent = pending.get(key)
    pending.delete(key)
    if (!sent) return isLeftover(t) ? [] : [{ ...t, pendingTWD: 0, remainingTWD: t.amountTWD, overTWD: 0 }]
    // Compared with the whole transfer, even one that is only a leftover by itself
    const gap = round2(t.amountTWD - sent.amountTWD)
    const evens = Math.abs(gap) < limit && (sent.foreign || mayHaveLeftover(t))
    return [{
      ...t,
      amountTWD: isLeftover(t) ? 0 : t.amountTWD,
      pendingTWD: sent.amountTWD,
      remainingTWD: evens ? 0 : Math.max(0, gap),
      overTWD: evens ? 0 : Math.max(0, -gap),
    }]
  })
  for (const { from, to, amountTWD } of pending.values()) {
    matched.push({ from, to, amountTWD: 0, pendingTWD: amountTWD, remainingTWD: 0, overTWD: amountTWD })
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
    const covered = transfers.filter(involves(userId)).reduce((s, t) => s + t.amountTWD, 0)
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
      pendingTWD: round2(rows.filter(r => (netTWD > 0 ? r.to : r.from) === userId).reduce((s, r) => s + r.pendingTWD, 0)),
      tailTWD: round2(Math.abs(netTWD) - covered),
    }
  }

  // Anyone with a balance is listed even if they are no longer a member, so the nets still add up to 0.
  const userIds = [...new Set([meId, ...memberIds, ...net.map(n => n.userId)])]
  const spend = counted.filter(r => r.kind === 'expense')
  const mine = rows.filter(involves(meId))
  const breakdowns = userIds.map(breakdownOf)
  // While I still have transfers, a stray cent from converting expenses is only in the breakdown
  const mentionLeftover = mine.length === 0 || allTransfers.some(t => involves(meId)(t) && isLeftover(t))

  return {
    status: rows.length > 0 ? (mine.length > 0 ? 'open' : 'meSettled') : spend.length > 0 ? 'allSettled' : 'empty',
    transfers,
    mine,
    others: rows.filter(r => !involves(meId)(r)),
    breakdowns,
    payments,
    totalSpendTWD: round2(spend.reduce((s, r) => s + twd(r.amount, r.currency), 0)),
    hasExcludedExpenses: records.some(r => r.kind === 'expense' && isRejected(r.expense_splits)),
    leftoverText: mentionLeftover ? leftoverText(breakdowns[0], breakdowns.length) : null,
  }
}

/**
 * Worded for whoever is reading: the one short of money is told so, not "nothing
 * to pay". Which repayment left it is only certain between two people who repaid
 * in one direction; otherwise the text names no direction.
 */
function leftoverText({ netTWD, tailTWD, sentTWD, receivedTWD }: MemberBreakdown, people: number): string | null {
  if (tailTWD <= 0) return null
  const amount = formatTWD(tailTWD)
  if (people !== 2 || (sentTWD > 0) === (receivedTWD > 0)) return `剩下 ${amount}，是換算零頭，不用處理`
  if (netTWD > 0) return `${sentTWD > receivedTWD ? '多付' : '少收'} ${amount}，是換算零頭`
  return receivedTWD > sentTWD ? `多收 ${amount}，是換算零頭` : `零頭 ${amount}，不用再付`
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
      return { to, rows: own, remainingTWD: sum(own, 'remainingTWD'), pendingTWD: sum(own, 'pendingTWD'), recount: own.some(r => r.recount) }
    })
    .sort((a, b) => isMine(b.rows) - isMine(a.rows) || size(b) - size(a))
}

/** What someone paid up front beyond their share (below 0: less than it), before any repayment. */
export const paidAheadTWD = (b: MemberBreakdown): number => round2(b.paidTWD - b.shareTWD)

/**
 * From that difference to what is left after confirmed repayments, e.g.
 * 原本少付 2,000 − 已還 800 ＝ 還要付 1,200. Told from the side the person started
 * on, so an ordinary repayment is always a subtraction.
 */
export function repaymentTerms(b: MemberBreakdown): RepaymentTerm[] {
  const ahead = paidAheadTWD(b)
  const debtor = ahead < 0 || (ahead === 0 && b.netTWD < 0)
  const onlyLeftover = b.netTWD !== 0 && b.tailTWD > 0 && !b.rows.length
  return [
    { sign: '', label: ahead === 0 ? '原本打平' : debtor ? '原本少付' : '原本多付', amountTWD: Math.abs(ahead) },
    ...(b.sentTWD > 0 ? [{ sign: debtor ? '−' as const : '＋' as const, label: debtor ? '已還' : '還給別人', amountTWD: b.sentTWD }] : []),
    ...(b.receivedTWD > 0 ? [{ sign: debtor ? '＋' as const : '−' as const, label: '已收到還款', amountTWD: b.receivedTWD }] : []),
    {
      sign: '＝', amountTWD: Math.abs(b.netTWD),
      label: b.netTWD === 0 ? '剛好打平' : onlyLeftover ? '換算的零頭，不用給' : b.netTWD < 0 ? '還要付' : '還能收回',
    },
  ]
}
