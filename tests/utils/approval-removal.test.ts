// SHARE-APPROVAL-1: what the trip and balance pages compute from a ledger that
// still holds rows written while expenses needed approval.
import { describe, it, expect } from 'vitest'
import { calculateMemberStats, calculateNetBalances, minimizeTransfers } from '@/lib/utils/balance'
import { countsTowardBalance } from '@/lib/utils/expenses'
import type { ApprovalStatus, Currency, ExpenseKind } from '@/types/database'

const RATE = 0.22 // 1 JPY = 0.22 TWD

type Rec = {
  id: string
  kind: ExpenseKind
  amount: number
  currency: Currency
  paid_by: string
  expense_splits: { expense_id: string; user_id: string; amount: number; approval_status: ApprovalStatus }[]
}

const rec = (
  id: string,
  kind: ExpenseKind,
  paid_by: string,
  splits: [string, number, ApprovalStatus][],
  currency: Currency = 'TWD',
): Rec => ({
  id, kind, paid_by, currency,
  amount: splits.reduce((sum, [, amount]) => sum + amount, 0),
  expense_splits: splits.map(([user_id, amount, approval_status]) => ({ expense_id: id, user_id, amount, approval_status })),
})

/** Same steps as src/app/(app)/trips/[id]/balance/page.tsx. */
function balance(records: Rec[]) {
  const rows = records.filter(countsTowardBalance)
  const splits = rows.flatMap(r => r.expense_splits)
  const net = calculateNetBalances(rows, splits, RATE)
  return {
    net: Object.fromEntries(net.map(n => [n.userId, Math.round(n.netTWD * 100) / 100])),
    sum: net.reduce((total, n) => total + n.netTWD, 0),
    transfers: minimizeTransfers(net),
    stats: calculateMemberStats(rows, splits, RATE),
  }
}

const approved = rec('old', 'expense', 'amy', [['amy', 100, 'approved'], ['ben', 100, 'approved']])
const pending = rec('stuck', 'expense', 'amy', [['amy', 100, 'approved'], ['ben', 100, 'pending'], ['guest', 100, 'approved']])
const rejected = rec('refused', 'expense', 'amy', [['amy', 500, 'approved'], ['ben', 500, 'rejected']])

describe('balances without expense approval', () => {
  it('already approved records keep their amounts', () => {
    expect(balance([approved]).net).toEqual({ amy: 100, ben: -100 })
  })

  it('a pending expense counts for everyone, the payer included', () => {
    const { net, sum, transfers } = balance([approved, pending])
    expect(net).toEqual({ amy: 300, ben: -200, guest: -100 })
    expect(sum).toBeCloseTo(0, 9)
    expect(transfers).toEqual([
      { from: 'ben', to: 'amy', amountTWD: 200 },
      { from: 'guest', to: 'amy', amountTWD: 100 },
    ])
  })

  it('a rejected expense changes nothing, not even for the payer', () => {
    expect(balance([approved, pending, rejected])).toEqual(balance([approved, pending]))
  })

  it('a settlement still needs the receiver: pending no, confirmed yes, rejected no', () => {
    const settle = (status: ApprovalStatus) => rec('pay', 'settlement', 'ben', [['amy', 200, status]])
    expect(balance([approved, pending, settle('pending')]).net).toEqual({ amy: 300, ben: -200, guest: -100 })
    expect(balance([approved, pending, settle('rejected')]).net).toEqual({ amy: 300, ben: -200, guest: -100 })
    expect(balance([approved, pending, settle('approved')]).net).toEqual({ amy: 100, ben: 0, guest: -100 })
  })

  it('nets still add up to 0 with guests, unbound members, foreign currency and odd cents', () => {
    const { sum, net } = balance([
      approved,
      pending,
      rejected,
      rec('yen', 'expense', 'guest', [['amy', 334, 'pending'], ['ben', 333, 'pending'], ['guest', 334, 'approved']], 'JPY'),
      rec('cents', 'expense', 'ben', [['amy', 3.34, 'pending'], ['ben', 3.33, 'approved'], ['unbound', 3.33, 'approved']]),
      rec('pay', 'settlement', 'guest', [['amy', 50, 'approved']]),
    ])
    expect(sum).toBeCloseTo(0, 9)
    expect(net.unbound).toBe(-3.33)
    expect(Object.keys(net).sort()).toEqual(['amy', 'ben', 'guest', 'unbound'])
  })
})
