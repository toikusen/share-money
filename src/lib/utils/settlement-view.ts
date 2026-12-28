import type { ApprovalStatus, Currency, ExpenseKind } from '@/types/database'
import { calculateNetBalances, minimizeTransfers, type Transfer } from './balance'
import { convertToTWD } from './currency'
import { countsTowardBalance, isRejected } from './expenses'

export type LedgerRecord = {
  id: string
  title: string
  amount: number
  currency: Currency
  paid_by: string
  paid_at: string
  kind: ExpenseKind
  expense_splits: { expense_id: string; user_id: string; amount: number; approval_status: ApprovalStatus }[]
}

/**
 * One "A gives B" line. `pendingTWD` is recorded but not confirmed by B: it is
 * not deducted from `amountTWD`, only from what A is still asked to pay.
 * `amountTWD` 0 = a pending payment that matches no current transfer.
 */
export type SettlementRow = Transfer & { pendingTWD: number; remainingTWD: number }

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
  /** Part of the net no transfer covers: rounding left by currency conversion */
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
}

export type BreakdownTerm = { kind: 'paid' | 'share' | 'sent' | 'received'; amountTWD: number; sign: '' | '−' | '＋' }

const round2 = (n: number) => Math.round(n * 100) / 100
const newestFirst = (a: { paidAt: string }, b: { paidAt: string }) => b.paidAt.localeCompare(a.paidAt)
const involves = (userId: string) => (t: Transfer) => t.from === userId || t.to === userId

/**
 * Everything the balance page shows, derived from one list of transfers.
 * Who counts (countsTowardBalance) and who pays whom (minimizeTransfers) are
 * the existing rules; this only arranges their result.
 *
 * `records` must keep the query's order: equal balances are paired in that order.
 */
export function buildSettlementView({ records, memberIds, meId, exchangeRate }: {
  records: LedgerRecord[]
  memberIds: string[]
  meId: string
  exchangeRate: number
}): SettlementView {
  const twd = (amount: number, currency: Currency) => convertToTWD(amount, currency, exchangeRate)

  const counted = records.filter(countsTowardBalance)
  const net = calculateNetBalances(counted, counted.flatMap(r => r.expense_splits), exchangeRate)
  const transfers = minimizeTransfers(net)

  const payments = records
    .filter(r => r.kind === 'settlement' && r.expense_splits.length > 0)
    .map(r => ({
      id: r.id, from: r.paid_by, to: r.expense_splits[0].user_id,
      amount: r.amount, currency: r.currency, paidAt: r.paid_at,
      status: r.expense_splits[0].approval_status,
    }))
    .sort(newestFirst)

  const pending = new Map<string, Transfer>()
  for (const p of payments) {
    if (p.status !== 'pending') continue
    const key = `${p.from}>${p.to}`
    const sum = (pending.get(key)?.amountTWD ?? 0) + twd(p.amount, p.currency)
    pending.set(key, { from: p.from, to: p.to, amountTWD: round2(sum) })
  }
  const rows: SettlementRow[] = transfers.map(t => {
    const key = `${t.from}>${t.to}`
    const pendingTWD = pending.get(key)?.amountTWD ?? 0
    pending.delete(key)
    return { ...t, pendingTWD, remainingTWD: Math.max(0, round2(t.amountTWD - pendingTWD)) }
  })
  for (const { from, to, amountTWD } of pending.values()) {
    rows.push({ from, to, amountTWD: 0, pendingTWD: amountTWD, remainingTWD: 0 })
  }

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
      tailTWD: round2(Math.abs(netTWD) - covered),
    }
  }

  // Anyone with a balance is listed even if they are no longer a member, so the nets still add up to 0.
  const userIds = [...new Set([meId, ...memberIds, ...net.map(n => n.userId)])]
  const spend = counted.filter(r => r.kind === 'expense')
  const mine = rows.filter(involves(meId))

  return {
    status: rows.length > 0 ? (mine.length > 0 ? 'open' : 'meSettled') : spend.length > 0 ? 'allSettled' : 'empty',
    transfers,
    mine,
    others: rows.filter(r => !involves(meId)(r)),
    breakdowns: userIds.map(breakdownOf),
    payments,
    totalSpendTWD: round2(spend.reduce((s, r) => s + twd(r.amount, r.currency), 0)),
    hasExcludedExpenses: records.some(r => r.kind === 'expense' && isRejected(r.expense_splits)),
  }
}

/**
 * The subtraction that leads to |net|, written so it runs from the big number
 * down: a creditor starts from what they paid, a debtor from their share.
 */
export function breakdownTerms(b: MemberBreakdown): BreakdownTerm[] {
  const out = [{ kind: 'paid' as const, amountTWD: b.paidTWD }, { kind: 'sent' as const, amountTWD: b.sentTWD }]
  const back = [{ kind: 'share' as const, amountTWD: b.shareTWD }, { kind: 'received' as const, amountTWD: b.receivedTWD }]
  const [plus, minus] = b.netTWD < 0 ? [back, out] : [out, back]
  return [
    ...plus.sort((x, y) => y.amountTWD - x.amountTWD).map((t, i) => ({ ...t, sign: i === 0 ? '' as const : '＋' as const })),
    ...minus.map(t => ({ ...t, sign: '−' as const })),
  ].filter(t => t.amountTWD > 0 || t.kind === 'paid' || t.kind === 'share')
}
