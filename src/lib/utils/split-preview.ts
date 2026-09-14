import { minimizeTransfers, type Transfer } from './balance'

export type Payer = { name: string; paid: number }
export const MAX_AMOUNT = 100_000_000

/** Reject unsupported amounts instead of silently changing their value. */
export function parseWholeAmount(raw: string): number | null {
  const value = raw.trim()
  if (!/^(\d+|\d{1,3}(,\d{3})+)$/.test(value)) return null
  const amount = Number(value.replaceAll(',', ''))
  return Number.isSafeInteger(amount) && amount <= MAX_AMOUNT ? amount : null
}

/** Settle independently calculated shares, preserving the original obligations. */
export function previewCustomSplit(payers: Payer[], shares: number[]): SplitPreview {
  if (payers.length < 2 || shares.length !== payers.length) throw new Error('至少需要兩位成員，並填入每人的應攤金額。')
  if ([...payers.map(p => p.paid), ...shares].some(n => !Number.isSafeInteger(n) || n < 0 || n > MAX_AMOUNT)) throw new Error('請輸入 0 至 100,000,000 的整數金額。')
  const total = payers.reduce((sum, p) => sum + p.paid, 0)
  if (!Number.isSafeInteger(total) || shares.reduce((sum, n) => sum + n, 0) !== total) throw new Error('已付總額與應攤總額必須相同，請先核對明細。')
  const nets = payers.map((p, i) => p.paid - shares[i])
  return { total, shares, nets, transfers: minimizeTransfers(nets.map((netTWD, i) => ({ userId: String(i), netTWD }))) }
}
export type SplitPreview = {
  total: number
  shares: number[]
  nets: number[]
  transfers: Transfer[]
}

/**
 * Equal-split preview for the public calculator: everyone owes the same share
 * of the total, and the remainder from an indivisible total lands on the first
 * members — the same rule the app applies, so 100 across 3 people is 34/33/33
 * and the shares always add back up to the total.
 *
 */
export function previewEqualSplit(payers: Payer[]): SplitPreview {
  if (payers.length < 2) throw new Error('至少需要兩位成員。')
  const total = payers.reduce((sum, p) => sum + p.paid, 0)
  const base = Math.floor(total / payers.length)
  const remainder = total - base * payers.length

  const shares = payers.map((_, i) => base + (i < remainder ? 1 : 0))
  return previewCustomSplit(payers, shares)
}
