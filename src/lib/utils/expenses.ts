import type { ApprovalStatus, ExpenseKind, SplitInput, Currency } from '@/types/database'
import { CURRENCIES } from './currency'

type Splits = { approval_status: ApprovalStatus }[]

/** The receiver confirmed this settlement (還款); false for one without splits. */
export function isSettlementConfirmed(splits: Splits): boolean {
  return splits.length > 0 && splits.every(s => s.approval_status === 'approved')
}

/** Any split rejected: a refused settlement, or an expense refused before approval was removed (0028). */
export function isRejected(splits: Splits): boolean {
  return splits.some(s => s.approval_status === 'rejected')
}

/**
 * Whether a record counts in balances, transfers and statistics — always as a
 * whole, so everyone's net keeps adding up to 0.
 *  - Expense: at once, nobody approves it. 'pending' is left over from before
 *    0028 and counts too; a rejected one stays out until its creator edits it.
 *  - Anything else (settlement): only after the receiver confirms.
 */
export function countsTowardBalance(record: { kind: ExpenseKind; expense_splits: Splits }): boolean {
  const { kind, expense_splits: splits } = record
  if (kind !== 'expense') return isSettlementConfirmed(splits)
  return splits.length > 0 && splits.every(s => s.approval_status === 'approved' || s.approval_status === 'pending')
}

/**
 * 「與我相關」= I paid it or I have a split.
 * `share` is my split amount (0 when I only paid), for the 你墊/你攤 row label.
 */
export function myInvolvement(
  expense: { paid_by: string; expense_splits: { user_id: string; amount: number }[] },
  userId: string,
): { related: boolean; paid: boolean; share: number } {
  const split = expense.expense_splits.find(s => s.user_id === userId)
  return {
    related: expense.paid_by === userId || split !== undefined,
    paid: expense.paid_by === userId,
    share: split?.amount ?? 0,
  }
}

/**
 * Validates expense input shared by create/update actions.
 * Returns an error message, or null when valid.
 */
export function validateExpenseInput(params: {
  title: string
  amount: number
  splits: SplitInput[]
}): string | null {
  const { title, amount, splits } = params
  if (!title.trim()) return '請輸入費用名稱'
  if (!(amount > 0)) return '金額必須大於 0'
  if (splits.length === 0) return '請選擇分擔成員'

  const splitSum = splits.reduce((s, sp) => s + sp.amount, 0)
  if (Math.abs(splitSum - amount) > 0.005) return '分擔金額總和不等於費用金額'

  return null
}

/**
 * Validates settlement input shared by the record-settlement action/UI.
 * Returns an error message, or null when valid.
 */
export function validateSettlementInput(params: {
  amount: number
  currency: Currency
  fromUser: string
  toUser: string
}): string | null {
  const { amount, currency, fromUser, toUser } = params
  if (!Number.isFinite(amount) || amount <= 0) return '金額必須大於 0'
  if (CURRENCIES[currency].decimals === 0 && !Number.isInteger(amount)) return '此幣別金額必須為整數'
  if (fromUser === toUser) return '不能還款給自己'
  return null
}
