import type { ApprovalStatus, Currency, ExpenseKind } from '@/types/database'
import { convertToTWD, formatAmount, isRate } from './currency'
import { dayKey } from './datetime'
import { countsTowardBalance, isRejected } from './expenses'
import { isToSelf } from './member-merge'

type SpendRecord = {
  amount: number
  currency: Currency
  paid_at: string
  kind: ExpenseKind
  expense_splits: { approval_status: ApprovalStatus }[]
}

/**
 * What was spent. `value` compares days with each other, `text` is what people
 * read. One currency stays as it was recorded; several are added up in TWD.
 */
export type Spend = { value: number; text: string }

export const UNKNOWN_AMOUNT = '金額算不出來'

/** Spending that counts: the same rule as the balance, without repayments. */
export const countsAsSpend = (record: Pick<SpendRecord, 'kind' | 'expense_splits'>): boolean =>
  record.kind === 'expense' && countsTowardBalance(record)

/**
 * Adds up what counts among `records`; everything else in the list is skipped.
 * null when it cannot be known: an unreadable amount, or currencies to mix
 * without a rate. A wrong total must never be shown instead.
 */
export function sumSpend(records: SpendRecord[], rate: number | null, inTWD = false): Spend | null {
  const counted = records.filter(countsAsSpend)
  if (counted.some(r => !Number.isFinite(r.amount))) return null
  const currency = counted[0]?.currency ?? 'TWD'
  if (counted.every(r => r.currency === currency) && !(inTWD && currency !== 'TWD')) {
    // Whole cents, or 0.1 + 0.2 would differ from 0.3
    const value = Math.round(counted.reduce((sum, r) => sum + r.amount, 0) * 100) / 100
    return { value, text: formatAmount(value, currency) }
  }
  if (!isRate(rate)) return null
  const value = Math.round(counted.reduce((sum, r) => sum + convertToTWD(r.amount, r.currency, rate), 0) * 100) / 100
  return { value, text: `約 ${formatAmount(value, 'TWD')}` }
}

/**
 * The balance counts foreign amounts 1:1 without a usable rate (usableRate);
 * people have to be told. A repayment that waits is on the pages as well, so it
 * needs one too; what was refused, and repayments to oneself, do not.
 */
export const needsRate = (
  records: { currency: Currency; kind: ExpenseKind; paid_by: string; expense_splits: { user_id: string; approval_status: ApprovalStatus }[] }[],
  rate: number | null,
): boolean => !isRate(rate) && records.some(r => r.currency !== 'TWD' && r.expense_splits.length > 0 && !isRejected(r.expense_splits) && !isToSelf(r))

/** A longer range is most likely a typo (or a ledger that runs for years): only days with spending are drawn. */
export const MAX_RANGE_DAYS = 366

const DAY_MS = 86_400_000
const toDay = (key: string) => Date.parse(`${key}T00:00:00Z`) / DAY_MS
const fromDay = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10)

export type ChartDay = { key: string; spend: Spend }

export type DailyChart = {
  days: ChartDay[]
  /** The day with the most spending, the earlier one of equals; null when nothing was spent */
  peak: ChartDay | null
  /** What to open first */
  defaultDay: string
  /** The range is longer than MAX_RANGE_DAYS, so days without spending are left out */
  tooLong: boolean
  /** The end is before the start: no range either */
  backwards: boolean
}

/**
 * The bars of a ledger with dates. Every day of the range has one, and so does
 * every day with spending outside it (flights booked months ahead): the bars
 * always add up to the ledger's total. `keep` is a day that must stay even if
 * its last expense was just deleted, because somebody is looking at it.
 *
 * null: nothing to draw. 'error': some amount cannot be known.
 */
export function buildDailyChart({ records, startDate, endDate, rate, today, timeZone, keep }: {
  records: SpendRecord[]
  startDate: string | null
  endDate: string | null
  rate: number | null
  /** YYYY-MM-DD */
  today: string
  timeZone?: string
  keep?: string | null
}): DailyChart | 'error' | null {
  if (!startDate && !endDate) return null
  const counted = records.filter(countsAsSpend)
  const mixed = counted.some(r => r.currency !== counted[0].currency)

  const byDay = new Map<string, SpendRecord[]>()
  for (const record of counted) {
    const key = dayKey(record.paid_at, timeZone)
    byDay.set(key, [...(byDay.get(key) ?? []), record])
  }

  const first = startDate ? toDay(startDate) : NaN
  const last = endDate ? toDay(endDate) : NaN
  const length = last - first + 1
  const tooLong = length > MAX_RANGE_DAYS
  const keys = new Set(byDay.keys())
  // An end before the start gives no days here, like a missing date does
  if (!tooLong) for (let i = 0; i < length; i++) keys.add(fromDay(first + i))

  const started = !startDate || today >= startDate
  const ended = !!endDate && today > endDate
  if (started && !ended) keys.add(today)
  if (keep) keys.add(keep)

  const days: ChartDay[] = []
  for (const key of [...keys].sort()) {
    const records = byDay.get(key) ?? []
    // Compared in one unit for all days, written the way the list writes it
    const compared = sumSpend(records, rate, mixed)
    const shown = sumSpend(records, rate)
    if (!compared || !shown) return 'error'
    days.push({ key, spend: { value: compared.value, text: shown.text } })
  }
  // One bar compares nothing with nothing
  if (days.length < 2) return null

  const top = days.reduce((best, day) => (day.spend.value > best.spend.value ? day : best))
  const peak = top.spend.value > 0 ? top : null
  const firstSpend = days.find(day => day.spend.value > 0)
  const defaultDay = !started ? (firstSpend ?? days[0]).key : ended ? (peak ?? days[0]).key : today
  return { days, peak, defaultDay, tooLong, backwards: last < first }
}
