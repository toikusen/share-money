import { afterEach, describe, expect, it, vi } from 'vitest'
import { groupTripsByYear, tripDateParts } from '@/lib/utils/trip-dates'

const trip = (id: string, start_date: string | null, end_date: string | null = start_date) => ({ id, start_date, end_date })
const filed = (...trips: ReturnType<typeof trip>[]) => groupTripsByYear(trips).map(g => [g.year, g.trips.map(t => t.id).join()])

afterEach(() => { vi.unstubAllEnvs() })

describe('groupTripsByYear', () => {
  it('puts the newest year first and ledgers without dates last, and keeps the order within', () => {
    expect(filed(trip('a', null), trip('b', '2026-01-02'), trip('c', '2027-06-01'), trip('d', '2026-12-30'), trip('e', null), trip('f', '2025-06-01')))
      .toEqual([[2027, 'c'], [2026, 'b,d'], [2025, 'f'], [null, 'a,e']])
  })

  it('goes by the start, and by the end only without one', () => {
    expect(filed(trip('across', '2026-12-30', '2027-01-03'), trip('until', null, '2027-01-03'), trip('from', '2025-06-01', null)))
      .toEqual([[2027, 'until'], [2026, 'across'], [2025, 'from']])
  })

  it('has a group for a single year, and none without ledgers', () => {
    expect(filed(trip('a', '2026-06-01'))).toEqual([[2026, 'a']])
    expect(filed()).toEqual([])
  })
})

describe('tripDateParts', () => {
  it.each([
    ['same year', '2026-06-01', '2026-06-07', '6/1 至 6/7', '2026 年 6/1 至 6/7'],
    ['into the next year', '2026-12-30', '2027-01-03', '12/30 至 2027 年 1/3', '2026 年 12/30 至 2027 年 1/3'],
    ['one day', '2026-06-01', '2026-06-01', '6/1', '2026 年 6/1'],
    ['only a start', '2026-06-01', null, '6/1 起', '2026 年 6/1 起'],
    ['only an end', null, '2026-06-07', '至 6/7', '至 2026 年 6/7'],
    ['no dates', null, null, '', ''],
  ])('%s', (_, start, end, inList, onPage) => {
    expect(tripDateParts(start, end, false).join(' ')).toBe(inList)
    expect(tripDateParts(start, end, true).join(' ')).toBe(onPage)
  })
})

it.each(['Pacific/Kiritimati', 'Pacific/Pago_Pago', 'Asia/Taipei', 'UTC'])('January 1 and December 31 stay in their year in %s', zone => {
  vi.stubEnv('TZ', zone)
  expect(filed(trip('first', '2027-01-01'), trip('last', '2026-12-31'))).toEqual([[2027, 'first'], [2026, 'last']])
  expect(tripDateParts('2026-12-31', '2027-01-01', true).join(' ')).toBe('2026 年 12/31 至 2027 年 1/1')
})
