import { describe, it, expect } from 'vitest'
import {
  validateExpenseInput,
  validateSettlementInput,
  countsTowardBalance,
  isRejected,
  isSettlementConfirmed,
  myInvolvement,
} from '@/lib/utils/expenses'
import type { ApprovalStatus, ExpenseKind } from '@/types/database'

const s = (...statuses: ApprovalStatus[]) => statuses.map(a => ({ approval_status: a }))

describe('countsTowardBalance', () => {
  const counts = (kind: ExpenseKind, ...statuses: ApprovalStatus[]) =>
    countsTowardBalance({ kind, expense_splits: s(...statuses) })

  it('expense: counts at once, including splits left pending from before 0028', () => {
    expect(counts('expense', 'approved', 'approved')).toBe(true)
    expect(counts('expense', 'approved', 'pending')).toBe(true)
    expect(counts('expense', 'pending', 'pending')).toBe(true)
  })

  it('expense: any rejected split keeps the whole record out', () => {
    expect(counts('expense', 'approved', 'rejected')).toBe(false)
    expect(counts('expense', 'pending', 'rejected')).toBe(false)
  })

  it('settlement: only after the receiver confirmed', () => {
    expect(counts('settlement', 'approved')).toBe(true)
    expect(counts('settlement', 'pending')).toBe(false)
    expect(counts('settlement', 'rejected')).toBe(false)
  })

  it('fails closed on missing or unknown values', () => {
    expect(counts('expense')).toBe(false)
    expect(counts('settlement')).toBe(false)
    expect(counts('expense', 'approved', null as unknown as ApprovalStatus)).toBe(false)
    expect(counts('expense', 'whatever' as ApprovalStatus)).toBe(false)
    expect(counts(undefined as unknown as ExpenseKind, 'pending')).toBe(false)
  })
})

describe('split status helpers', () => {
  it('isSettlementConfirmed: every split approved, and at least one', () => {
    expect(isSettlementConfirmed(s('approved'))).toBe(true)
    expect(isSettlementConfirmed(s('pending'))).toBe(false)
    expect(isSettlementConfirmed([])).toBe(false)
  })

  it('isRejected: any split rejected', () => {
    expect(isRejected(s('approved', 'rejected'))).toBe(true)
    expect(isRejected(s('approved', 'pending'))).toBe(false)
  })
})

describe('validateExpenseInput', () => {
  const validInput = {
    title: '拉麵午餐',
    amount: 100,
    splits: [
      { user_id: 'a', amount: 50 },
      { user_id: 'b', amount: 50 },
    ],
  }

  it('returns null for valid input', () => {
    expect(validateExpenseInput(validInput)).toBeNull()
  })

  it('rejects empty title', () => {
    expect(validateExpenseInput({ ...validInput, title: '  ' })).toBe('請輸入費用名稱')
  })

  it('rejects zero or negative amount', () => {
    expect(validateExpenseInput({ ...validInput, amount: 0 })).toBe('金額必須大於 0')
    expect(validateExpenseInput({ ...validInput, amount: -10 })).toBe('金額必須大於 0')
  })

  it('rejects NaN amount', () => {
    expect(validateExpenseInput({ ...validInput, amount: NaN })).toBe('金額必須大於 0')
  })

  it('rejects empty splits', () => {
    expect(validateExpenseInput({ ...validInput, splits: [] })).toBe('請選擇分擔成員')
  })

  it('rejects split sum mismatch', () => {
    expect(
      validateExpenseInput({
        ...validInput,
        splits: [
          { user_id: 'a', amount: 50 },
          { user_id: 'b', amount: 40 },
        ],
      })
    ).toBe('分擔金額總和不等於費用金額')
  })

  it('allows sub-cent rounding tolerance in split sum', () => {
    expect(
      validateExpenseInput({
        ...validInput,
        amount: 10,
        splits: [
          { user_id: 'a', amount: 3.34 },
          { user_id: 'b', amount: 3.33 },
          { user_id: 'c', amount: 3.33 },
        ],
      })
    ).toBeNull()
  })
})

describe('validateSettlementInput', () => {
  const base = { amount: 500, currency: 'TWD' as const, fromUser: 'a', toUser: 'b' }

  it('accepts a valid input', () => {
    expect(validateSettlementInput(base)).toBeNull()
  })
  it('rejects non-positive and non-finite amounts', () => {
    expect(validateSettlementInput({ ...base, amount: 0 })).toBe('金額必須大於 0')
    expect(validateSettlementInput({ ...base, amount: -5 })).toBe('金額必須大於 0')
    expect(validateSettlementInput({ ...base, amount: NaN })).toBe('金額必須大於 0')
    expect(validateSettlementInput({ ...base, amount: Infinity })).toBe('金額必須大於 0')
  })
  it('rejects fractional amounts in zero-decimal currencies', () => {
    expect(validateSettlementInput({ ...base, currency: 'JPY', amount: 100.5 })).toBe('此幣別金額必須為整數')
    expect(validateSettlementInput({ ...base, currency: 'JPY', amount: 100 })).toBeNull()
  })
  it('rejects settling with yourself', () => {
    expect(validateSettlementInput({ ...base, toUser: 'a' })).toBe('不能還款給自己')
  })
})

describe('myInvolvement', () => {
  const exp = (paid_by: string, splits: Array<[string, number]>) => ({
    paid_by,
    expense_splits: splits.map(([user_id, amount]) => ({ user_id, amount })),
  })

  it('related when I paid, even with no split of mine', () => {
    expect(myInvolvement(exp('me', [['other', 300]]), 'me'))
      .toEqual({ related: true, paid: true, share: 0 })
  })
  it('related when I have a split but did not pay', () => {
    expect(myInvolvement(exp('other', [['me', 120], ['other', 180]]), 'me'))
      .toEqual({ related: true, paid: false, share: 120 })
  })
  it('paid and split both mine', () => {
    expect(myInvolvement(exp('me', [['me', 150], ['other', 150]]), 'me'))
      .toEqual({ related: true, paid: true, share: 150 })
  })
  it('unrelated when neither payer nor in splits', () => {
    expect(myInvolvement(exp('a', [['b', 100]]), 'me'))
      .toEqual({ related: false, paid: false, share: 0 })
  })
})
