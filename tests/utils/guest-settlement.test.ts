import { describe, it, expect } from 'vitest'
import { splitEqually } from '@/lib/utils/currency'
import { calculateMemberStats, calculateNetBalances, minimizeTransfers } from '@/lib/utils/balance'
import type { Currency } from '@/types/database'

// SHARE-GUEST-1: a 臨時成員 is a placeholder profile id. The money path
// (splitEqually → expense_splits → balance → transfers) must treat it exactly
// like an account, including when the total does not divide evenly.
const MOM = '9f1c2b7e-0000-4000-8000-00000000abcd' // guest (placeholder profile)
const ALICE = 'a0000000-0000-4000-8000-000000000001'
const BOB = 'b0000000-0000-4000-8000-000000000002'

type Expense = { id: string; amount: number; currency: Currency; paid_by: string }
type Split = { expense_id: string; user_id: string; amount: number }

/** Builds an equally split expense the way ExpenseForm does (remainder on the first member). */
function equalExpense(id: string, amount: number, currency: Currency, paidBy: string, members: string[]) {
  const shares = splitEqually(amount, members.length, currency)
  const expense: Expense = { id, amount, currency, paid_by: paidBy }
  const splits: Split[] = members.map((user_id, i) => ({ expense_id: id, user_id, amount: shares[i] }))
  return { expense, splits }
}

const net = (balances: { userId: string; netTWD: number }[], id: string) =>
  balances.find(b => b.userId === id)?.netTWD ?? 0

/** Records each suggested transfer as a repayment (payer = debtor, split = creditor). */
function settle(expenses: Expense[], splits: Split[], rate: number) {
  const transfers = minimizeTransfers(calculateNetBalances(expenses, splits, rate))
  const repayments = transfers.map((t, i) => ({
    expense: { id: `s${i}`, amount: t.amountTWD, currency: 'TWD' as const, paid_by: t.from },
    split: { expense_id: `s${i}`, user_id: t.to, amount: t.amountTWD },
  }))
  return {
    transfers,
    after: calculateNetBalances(
      [...expenses, ...repayments.map(r => r.expense)],
      [...splits, ...repayments.map(r => r.split)],
      rate,
    ),
  }
}

describe('guest member settlement with remainders', () => {
  it('guest pays NT$100 for three: 33.34 / 33.33 / 33.33, nothing lost', () => {
    const { expense, splits } = equalExpense('e1', 100, 'TWD', MOM, [ALICE, MOM, BOB])
    expect(splits.map(s => s.amount)).toEqual([33.34, 33.33, 33.33])
    expect(splits.reduce((s, x) => s + x.amount, 0)).toBeCloseTo(100, 10)

    const balances = calculateNetBalances([expense], splits, 1)
    expect(net(balances, MOM)).toBeCloseTo(66.67, 10)
    expect(net(balances, ALICE)).toBeCloseTo(-33.34, 10)
    expect(net(balances, BOB)).toBeCloseTo(-33.33, 10)

    expect(minimizeTransfers(balances)).toEqual([
      { from: ALICE, to: MOM, amountTWD: 33.34 },
      { from: BOB, to: MOM, amountTWD: 33.33 },
    ])
  })

  it('guest gets the remainder when listed first: ¥1,001 for three is 335 / 333 / 333', () => {
    const { expense, splits } = equalExpense('e1', 1001, 'JPY', ALICE, [MOM, ALICE, BOB])
    expect(splits.map(s => s.amount)).toEqual([335, 333, 333])

    const stats = calculateMemberStats([expense], splits, 0.2)
    const mom = stats.find(s => s.userId === MOM)!
    expect(mom).toEqual({ userId: MOM, paidTWD: 0, owedTWD: 67, netTWD: -67 })
    // alice paid ¥1,001 = NT$200.20, owes ¥333 = NT$66.60
    expect(stats.find(s => s.userId === ALICE)!.netTWD).toBe(133.6)
    expect(stats.reduce((s, x) => s + x.netTWD, 0)).toBeCloseTo(0, 10)
  })

  it('a guest balance is the same as an account in the same seat', () => {
    const asGuest = equalExpense('e1', 1000, 'TWD', MOM, [ALICE, MOM, BOB])
    const asAccount = equalExpense('e1', 1000, 'TWD', 'real-user', [ALICE, 'real-user', BOB])
    const g = calculateNetBalances([asGuest.expense], asGuest.splits, 1)
    const a = calculateNetBalances([asAccount.expense], asAccount.splits, 1)
    expect(net(g, MOM)).toBe(net(a, 'real-user'))
    expect(net(g, ALICE)).toBe(net(a, ALICE))
    expect(net(g, BOB)).toBe(net(a, BOB))
  })

  it('many indivisible bills across currencies settle to zero, guest included', () => {
    const rate = 0.2173
    const bills = [
      equalExpense('e1', 100, 'TWD', MOM, [ALICE, MOM, BOB]),
      equalExpense('e2', 10, 'TWD', ALICE, [MOM, ALICE, BOB]),
      equalExpense('e3', 1001, 'JPY', BOB, [ALICE, BOB, MOM]),
      equalExpense('e4', 777, 'JPY', MOM, [MOM, BOB]),
      equalExpense('e5', 0.05, 'TWD', ALICE, [ALICE, MOM, BOB]),
    ]
    const expenses = bills.map(b => b.expense)
    const splits = bills.flatMap(b => b.splits)

    // every bill's shares add back up to its total
    for (const b of bills) {
      expect(b.splits.reduce((s, x) => s + x.amount, 0)).toBeCloseTo(b.expense.amount, 10)
    }

    const before = calculateNetBalances(expenses, splits, rate)
    expect(before.reduce((s, b) => s + b.netTWD, 0)).toBeCloseTo(0, 1)

    const { transfers, after } = settle(expenses, splits, rate)
    expect(transfers.length).toBeGreaterThan(0)
    expect(transfers.some(t => t.from === MOM || t.to === MOM)).toBe(true)
    for (const b of after) expect(Math.abs(b.netTWD)).toBeLessThan(0.01)
    expect(minimizeTransfers(after)).toEqual([])
  })

  it('binding the guest to an account keeps every amount (ids rewritten only)', () => {
    const bills = [
      equalExpense('e1', 100, 'TWD', MOM, [ALICE, MOM, BOB]),
      equalExpense('e2', 1001, 'JPY', ALICE, [MOM, ALICE, BOB]),
    ]
    const expenses = bills.map(b => b.expense)
    const splits = bills.flatMap(b => b.splits)
    const rebind = (id: string) => (id === MOM ? 'mom-account' : id)

    const before = calculateNetBalances(expenses, splits, 0.2)
    const after = calculateNetBalances(
      expenses.map(e => ({ ...e, paid_by: rebind(e.paid_by) })),
      splits.map(s => ({ ...s, user_id: rebind(s.user_id) })),
      0.2,
    )
    expect(net(after, 'mom-account')).toBe(net(before, MOM))
    expect(net(after, MOM)).toBe(0)
  })
})
