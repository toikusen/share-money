import { describe, expect, it } from 'vitest'
import { buildDailyChart, MAX_RANGE_DAYS, needsRate, sumSpend, type DailyChart } from '@/lib/utils/daily-spend'
import { longDay } from '@/lib/utils/datetime'
import type { ApprovalStatus, Currency, ExpenseKind } from '@/types/database'

const spend = (day: string, amount: number, currency: Currency = 'JPY', status: ApprovalStatus = 'approved', kind: ExpenseKind = 'expense') =>
  ({ amount, currency, kind, paid_by: 'me', paid_at: `${day}T04:00:00Z`, expense_splits: [{ user_id: 'mei', approval_status: status }] })

const build = (records: ReturnType<typeof spend>[], opts: Partial<Parameters<typeof buildDailyChart>[0]> = {}) =>
  buildDailyChart({ records, startDate: '2026-06-10', endDate: '2026-06-14', rate: 0.2, today: '2026-06-13', ...opts })
const chart = (...args: Parameters<typeof build>) => build(...args) as DailyChart
const keys = (c: DailyChart) => c.days.map(d => d.key)

describe('sumSpend: the one rule for every total', () => {
  const rows = [
    spend('2026-06-10', 1000), spend('2026-06-10', 70000, 'JPY', 'rejected'),
    spend('2026-06-10', 500, 'TWD', 'approved', 'settlement'), spend('2026-06-10', 200, 'JPY', 'pending'),
  ]
  it('leaves out refused expenses and repayments', () => {
    expect(sumSpend(rows, 0.2)).toEqual({ value: 1200, text: '¥1,200' })
  })
  it('says 約 as soon as something was converted, and only then', () => {
    expect(sumSpend([...rows, spend('2026-06-11', 100, 'TWD')], 0.2)).toEqual({ value: 340, text: '約 NT$340' })
    expect(sumSpend(rows, 0.2, true)!.text).toBe('約 NT$240')
    expect(sumSpend([spend('2026-06-11', 100, 'TWD')], null, true)!.text).toBe('NT$100')
  })
  it('mixed currencies without a usable rate have no total; one currency needs none', () => {
    const mixed = [spend('2026-06-10', 1000), spend('2026-06-10', 100, 'TWD')]
    for (const rate of [null, 0, -1, NaN]) {
      expect(sumSpend(mixed, rate)).toBeNull()
      expect(sumSpend(rows, rate)!.text).toBe('¥1,200')
      expect(build(mixed, { rate })).toBe('error')
      expect(needsRate(mixed, rate)).toBe(true)
    }
    expect(needsRate(mixed, 0.2)).toBe(false)
    expect(needsRate([spend('2026-06-10', 1000, 'JPY', 'rejected'), spend('2026-06-10', 1, 'TWD')], null)).toBe(false)
  })
  it('a repayment to oneself needs no rate: it is not counted; every other one does', () => {
    const repaid = spend('2026-06-10', 1000, 'JPY', 'approved', 'settlement')
    expect(needsRate([repaid], null)).toBe(true)
    expect(needsRate([{ ...repaid, paid_by: 'mei' }], null)).toBe(false)
  })
  it('a repayment that waits needs a rate, a refused one does not', () => {
    const repaid = (status: 'pending' | 'rejected') => [spend('2026-06-10', 1000, 'JPY', status, 'settlement')]
    expect([needsRate(repaid('pending'), null), needsRate(repaid('pending'), 0.2), needsRate(repaid('rejected'), null)]).toEqual([true, false, false])
  })
  it('an unreadable amount has no total', () => {
    expect(sumSpend([spend('2026-06-10', NaN), spend('2026-06-10', 5)], 0.2)).toBeNull()
    expect(build([spend('2026-06-10', NaN)])).toBe('error')
  })
  it('large amounts keep their cents', () => {
    expect(sumSpend([spend('2026-06-10', 99999999.99, 'TWD'), spend('2026-06-10', 0.01, 'TWD')], null)!.text).toBe('NT$100,000,000')
  })
})

describe('buildDailyChart', () => {
  it('no dates, no chart', () => {
    expect(build([spend('2026-06-10', 1)], { startDate: null, endDate: null })).toBeNull()
  })
  it('has every day of the trip, and days outside it only when money was spent', () => {
    const c = chart([spend('2026-04-01', 90000), spend('2026-06-12', 5)])
    expect(keys(c)).toEqual(['2026-04-01', '2026-06-10', '2026-06-11', '2026-06-12', '2026-06-13', '2026-06-14'])
    expect(c.peak?.key).toBe('2026-04-01')
  })
  it('the peak is the earlier of equal days, and nobody when nothing was spent', () => {
    expect(chart([spend('2026-06-13', 300), spend('2026-06-11', 100), spend('2026-06-11', 200)]).peak?.key).toBe('2026-06-11')
    expect(chart([]).peak).toBeNull()
    // Compared as recorded: converted, 3 × ¥33 would come to more than ¥99
    expect(chart([spend('2026-06-11', 99), ...[1, 2, 3].map(() => spend('2026-06-12', 33))], { rate: 0.2187 }).peak?.key).toBe('2026-06-11')
  })
  it('a refused expense never makes a peak', () => {
    expect(chart([spend('2026-06-11', 70000, 'JPY', 'rejected'), spend('2026-06-12', 5)]).peak?.key).toBe('2026-06-12')
  })
  it('opens on today, the first day with spending, or the peak', () => {
    const rows = [spend('2026-06-11', 100), spend('2026-06-12', 300)]
    expect(chart(rows).defaultDay).toBe('2026-06-13')
    expect(chart(rows, { today: '2026-06-01' }).defaultDay).toBe('2026-06-11')
    expect(chart(rows, { today: '2026-06-15' }).defaultDay).toBe('2026-06-12')
    expect(chart(rows, { today: '2026-06-14' }).defaultDay).toBe('2026-06-14')
    expect(chart([], { today: '2026-06-01' }).defaultDay).toBe('2026-06-10')
  })
  it('one date only: days with spending, and today while it runs', () => {
    const rows = [spend('2026-06-11', 100), spend('2026-06-12', 300)]
    expect(keys(chart(rows, { endDate: null, today: '2027-06-01' }))).toEqual(['2026-06-11', '2026-06-12', '2027-06-01'])
    expect(keys(chart(rows, { startDate: null, today: '2026-06-20' }))).toEqual(['2026-06-11', '2026-06-12'])
  })
  it('a range over a year, or backwards, draws only days with spending', () => {
    const rows = [spend('2026-06-11', 100), spend('2026-06-12', 300)]
    const typo = chart(rows, { startDate: '0206-06-10', today: '2026-06-12' })
    expect(typo.tooLong).toBe(true)
    expect(keys(typo)).toEqual(['2026-06-11', '2026-06-12'])
    const backwards = chart(rows, { startDate: '2026-06-14', endDate: '2026-06-10', today: '2026-06-01' })
    expect(keys(backwards)).toEqual(['2026-06-11', '2026-06-12'])
    expect([backwards.backwards, typo.backwards, chart(rows, { startDate: null }).backwards]).toEqual([true, false, false])
    const year = chart([], { startDate: '2025-01-01', endDate: '2025-12-31' })
    expect([year.tooLong, year.days.length <= MAX_RANGE_DAYS]).toEqual([false, true])
  })
  it('keeps the day somebody is looking at', () => {
    expect(keys(chart([], { keep: '2026-05-01' }))).toContain('2026-05-01')
  })
  it('days follow the time zone, also across the end of daylight saving', () => {
    const late = [{ ...spend('2026-06-12', 100), paid_at: '2026-06-12T17:00:00Z' }]
    expect(chart(late, { timeZone: 'Asia/Taipei' }).peak?.key).toBe('2026-06-13')
    expect(chart(late, { timeZone: 'America/New_York' }).peak?.key).toBe('2026-06-12')
    const autumn = chart([], { startDate: '2026-10-30', endDate: '2026-11-03', today: '2026-12-01', timeZone: 'America/New_York' })
    expect(keys(autumn)).toEqual(['2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02', '2026-11-03'])
  })
})

it('longDay names the weekday, and the year only when it is another one', () => {
  expect(longDay('2026-06-12', '2026-06-14')).toBe('6/12（五）')
  expect(longDay('2025-12-31', '2026-01-01')).toBe('2025/12/31（三）')
})
