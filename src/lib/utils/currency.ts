import type { Currency, ForeignCurrency, SplitInput } from '@/types/database'

export const CURRENCIES: Record<Currency, { label: string; symbol: string; decimals: number }> = {
  JPY: { label: '日圓', symbol: '¥', decimals: 0 },
  KRW: { label: '韓元', symbol: '₩', decimals: 0 },
  VND: { label: '越南盾', symbol: '₫', decimals: 0 },
  USD: { label: '美金', symbol: '$', decimals: 2 },
  HKD: { label: '港幣', symbol: 'HK$', decimals: 2 },
  CNY: { label: '人民幣', symbol: 'CN¥', decimals: 2 },
  EUR: { label: '歐元', symbol: '€', decimals: 2 },
  THB: { label: '泰銖', symbol: '฿', decimals: 2 },
  GBP: { label: '英鎊', symbol: '£', decimals: 2 },
  TWD: { label: '台幣', symbol: 'NT$', decimals: 2 },
}

export const FOREIGN_CURRENCIES: ForeignCurrency[] =
  (Object.keys(CURRENCIES) as Currency[]).filter((c): c is ForeignCurrency => c !== 'TWD')

/** 從 USD 基準匯率表算出 外幣→TWD 匯率；家用幣或缺資料回傳 null。 */
export function foreignToTwdRate(usdRates: Record<string, number>, currency: Currency): number | null {
  if (currency === 'TWD') return null
  const usdTwd = usdRates['USDTWD']
  const usdCur = usdRates[`USD${currency}`]
  if (!usdTwd || !usdCur) return null
  return Math.round((usdTwd / usdCur) * 10000) / 10000
}

export function convertToTWD(amount: number, currency: Currency, rate: number): number {
  if (currency === 'TWD') return amount
  return Math.round(amount * rate * 100) / 100
}

/** A missing, zero or unreadable rate counts foreign amounts 1:1, so a debt never converts to nothing. */
export const usableRate = (rate: number | null): number => (isRate(rate) ? rate : 1)

export const isRate = (rate: number | null): rate is number => Number.isFinite(rate) && rate! > 0

/** 2837 → "2,837"; 333.3 → "333.30". Decimals appear only when there are any, so sums on screen add up. */
function digits(amount: number, decimals: number): string {
  if (!Number.isFinite(amount)) return '—'
  const scale = 10 ** decimals
  const units = Math.round(amount * scale) || 0 // never "-0"
  const shown = units % scale === 0 ? 0 : decimals
  return (units / scale).toLocaleString('zh-TW', { minimumFractionDigits: shown, maximumFractionDigits: shown })
}

/** The one way an amount is written, on every page: NT$2,837, NT$333.30, ¥6,000. */
export function formatAmount(amount: number, currency: Currency): string {
  const { symbol, decimals } = CURRENCIES[currency]
  return `${symbol}${digits(amount, decimals)}`
}

/** Without the sign: who gives whom is always in the words next to it. */
export const twdDigits = (amount: number): string => digits(Math.abs(amount), CURRENCIES.TWD.decimals)

export const formatTWD = (amount: number) => `NT$${twdDigits(amount)}`

export type Money = { amount: number; currency: Currency }

/** One entry per currency, TWD first: the same money always reads the same. */
export function sumMoney(list: Money[]): Money[] {
  const order: Currency[] = ['TWD', ...FOREIGN_CURRENCIES]
  return order.flatMap(currency => {
    const own = list.filter(m => m.currency === currency)
    return own.length > 0 ? [{ currency, amount: Math.round(own.reduce((sum, m) => sum + m.amount, 0) * 100) / 100 }] : []
  })
}

/**
 * What waits for a confirmation. `pendingIn` is there only when some of it is
 * foreign and there is no rate: then it is written as it was recorded.
 */
export type Waiting = { pendingTWD: number; pendingIn?: Money[] }

/** `pendingIn` of several together. One without it waits in TWD, which must not get lost next to the others. */
export function sumPendingIn(list: Waiting[]): Pick<Waiting, 'pendingIn'> {
  if (!list.some(w => w.pendingIn)) return {}
  return { pendingIn: sumMoney(list.flatMap(w => w.pendingIn ?? (w.pendingTWD ? [{ amount: w.pendingTWD, currency: 'TWD' as const }] : []))) }
}

/** NT$200, or without a rate NT$200＋¥1,000 */
export const waitingText = ({ pendingTWD, pendingIn }: Waiting): string =>
  pendingIn ? pendingIn.map(m => formatAmount(m.amount, m.currency)).join('＋') : formatTWD(pendingTWD)

/** Estimate in the ledger's foreign currency, e.g. "約 14,185 日圓". */
export function approxForeign(amountTWD: number, currency: Currency, rate: number): string {
  const { label, decimals } = CURRENCIES[currency]
  return `約 ${digits(Math.abs(amountTWD) / rate, decimals)} ${label}`
}

/**
 * Checks whether existing split amounts match what splitEqually would
 * produce, so an expense can be reopened in "equal" mode when editing.
 */
export function isEqualSplit(total: number, currency: Currency, amounts: number[]): boolean {
  if (amounts.length === 0) return false
  const expected = splitEqually(total, amounts.length, currency)
  const sorted = [...amounts].sort((a, b) => a - b)
  const expectedSorted = [...expected].sort((a, b) => a - b)
  return sorted.every((amt, i) => Math.abs(amt - expectedSorted[i]) < 0.005)
}

export type HybridSplitEntry = { id: string; custom: number | null }

export type HybridSplitResult = {
  splits: Array<{ user_id: string; amount: number }>
  customSum: number
  remaining: number
  autoCount: number
  valid: boolean
}

/**
 * Hybrid split: members with a custom amount pay exactly that; members with
 * `custom: null` share the remaining total equally (zero-decimal vs 2-decimal
 * rounding follows splitEqually). Invalid when custom amounts exceed the total, or when
 * everyone is custom and the sum doesn't match the total.
 */
export function splitWithRemainder(
  total: number,
  currency: Currency,
  entries: HybridSplitEntry[],
): HybridSplitResult {
  const decimals = CURRENCIES[currency].decimals
  const round = (n: number) =>
    decimals === 0 ? Math.round(n) : Math.round(n * 100) / 100

  const customSum = round(entries.reduce((sum, e) => sum + (e.custom ?? 0), 0))
  const remaining = round(total - customSum)
  const autoEntries = entries.filter(e => e.custom == null)
  const autoAmounts = splitEqually(Math.max(remaining, 0), autoEntries.length, currency)

  let autoIndex = 0
  const splits = entries.map(e => ({
    user_id: e.id,
    amount: e.custom ?? autoAmounts[autoIndex++],
  }))

  const valid = autoEntries.length > 0
    ? remaining >= -0.005
    : Math.abs(customSum - total) < 0.005

  return { splits, customSum, remaining, autoCount: autoEntries.length, valid }
}

/**
 * splitEqually for named people, returned in the order of `ids`. The remainder
 * goes to whoever has the largest share in `current` (ties: first in `ids`),
 * the rule merge_shares uses in SQL, so saving an old equal expense again does
 * not hand the odd cents to someone else.
 */
export function splitEquallyAmong(total: number, currency: Currency, ids: string[], current: SplitInput[] = []): SplitInput[] {
  const own = (id: string) => current.find(s => s.user_id === id)?.amount ?? 0
  const first = ids.reduce((best, id) => (own(id) > own(best) ? id : best), ids[0])
  const [withRemainder, base] = splitEqually(total, ids.length, currency)
  return ids.map(id => ({ user_id: id, amount: id === first ? withRemainder : base }))
}

export function splitEqually(total: number, count: number, currency: Currency): number[] {
  if (count === 0) return []
  if (CURRENCIES[currency].decimals === 0) {
    const base = Math.floor(total / count)
    const remainder = Math.round(total) - base * count
    return Array.from({ length: count }, (_, i) => (i === 0 ? base + remainder : base))
  }
  const base = Math.floor((total / count) * 100) / 100
  const remainder = Math.round((total - base * count) * 100) / 100
  return Array.from({ length: count }, (_, i) =>
    i === 0 ? Math.round((base + remainder) * 100) / 100 : base
  )
}
