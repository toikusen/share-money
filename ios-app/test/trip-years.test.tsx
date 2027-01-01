import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'

const db = vi.hoisted(() => ({ trips: [] as unknown }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }), notFound: () => { throw new Error('404') }, redirect: () => { throw new Error('login') } }))
vi.mock('@/lib/actions/expenses', () => ({}))
vi.mock('@/lib/actions/trips', () => ({ fetchForeignRates: async () => ({}) }))
vi.mock('@/lib/actions/members', () => ({}))
vi.mock('@/lib/reviews', () => ({ getPendingSettlementCount: async () => 0 }))
vi.mock('@/lib/site-url', () => ({ getRequestSiteUrl: async () => 'https://example.com' }))
vi.mock('@/components/trips/TripMembers', () => ({ TripMembers: () => null }))
vi.mock('@/components/trips/TripSettings', () => ({ TripSettings: () => null }))
vi.mock('@/components/expenses/AddExpenseModal', () => ({ AddExpenseModal: () => null }))
vi.mock('@/components/expenses/ExpenseList', () => ({ ExpenseList: () => null }))
vi.mock('../src/Join', () => ({ PasteInvite: () => null }))
vi.mock('../src/Settings', () => ({ AskForNotices: () => null }))
vi.mock('@/lib/supabase/server', () => ({
  getAuthUser: async () => ({ id: 'me' }),
  createClient: async () => ({
    from() {
      const list = { eq: () => list, order: () => list, then: (ok: (r: unknown) => unknown) => Promise.resolve({ data: db.trips, error: null }).then(ok) }
      return { select: (columns: string) => (columns.includes('expenses_count') ? ledgerQuery({ trip: db.trips, members: [], expenses: [] }).select(columns) : list) }
    },
    rpc: async () => ({ data: [], error: null }),
  }),
}))

import { ledgerQuery } from '../../tests/fake-ledger.mjs'
import TripsPage from '@/app/(app)/trips/page'
import TripPage from '@/app/(app)/trips/[id]/page'
import { Trips } from '../src/Trips'
import { Ledger } from '../src/Ledger'
import type { AppLedger, AppTrips } from '@/lib/app-ledger'

vi.mock('../src/boot', () => ({ session: {}, device: { subscribe: () => () => {}, getState: () => 'off' } }))
vi.mock('../src/native', () => ({ native: {} }))
vi.stubGlobal('__TRIAL__', true)

let seq = 0
const trip = (name: string, start_date: string | null, end_date: string | null, type = 'travel') =>
  ({ id: `t${++seq}`, name, type, start_date, end_date, created_by: 'me', created_at: '', invite_token: 'x', foreign_currency: null, exchange_rate: null, members: [{ count: 3 }] })
const words = (markup: string) => markup.replace(/<svg.*?<\/svg>/g, '').replace(/<[^>]+>/g, '')

const website = async (trips: unknown[]) => { db.trips = trips; return renderToStaticMarkup(await TripsPage()) }
const app = async (trips: unknown[]) => renderToStaticMarkup(<Trips data={{ me: 'me', trips } as AppTrips} />)
const websiteLedger = async (one: unknown) => { db.trips = one; return renderToStaticMarkup(await TripPage({ params: Promise.resolve({ id: 't' }) })) }
const appLedger = async (one: unknown) => renderToStaticMarkup(<Ledger data={{ me: 'me', trip: one, members: [], expenses: [], photos: {}, rateMissing: false, settlement: null } as unknown as AppLedger} />)

beforeEach(() => { seq = 0 })

describe.each([['the website', website, websiteLedger], ['the app', app, appLedger]])('%s', (_, list, ledger) => {
  it('lists the ledgers under a heading for each year', async () => {
    const markup = await list([
      trip('長期的', null, null, 'household'), trip('同年', '2026-06-01', '2026-06-07'), trip('明年', '2027-06-01', '2027-06-01'),
      trip('跨年', '2026-12-30', '2027-01-03'), trip('還沒定', null, null), trip('只有結束', null, '2027-06-07'), trip('只有開始', '2026-06-01', null), trip('聚餐', null, null, 'dining'),
    ])
    expect([...markup.matchAll(/<h2[^>]*>(.*?)<\/h2>/g)].map(m => m[1])).toEqual(['2027 年', '2026 年', '沒有日期'])
    const [, y2027, y2026, none] = markup.split('<h2').map(words)
    expect(y2027).toMatch(/明年6\/1 · 3 人.*只有結束至 6\/7 · 3 人/)
    expect(y2026).toMatch(/同年6\/1 至 6\/7 · 3 人.*跨年12\/30 至 2027 年 1\/3 · 3 人.*只有開始6\/1 起 · 3 人/)
    expect(none).toMatch(/長期的長期 · 3 人.*還沒定未設定日期 · 3 人.*聚餐未設定日期 · 3 人/)
  })

  it('has the heading for a single year too, and none without ledgers', async () => {
    expect(await list([trip('同年', '2026-06-01', '2026-06-07')])).toMatch(/<h2[^>]*>2026 年<\/h2>/)
    const empty = await list([])
    expect(empty).not.toContain('<h2')
    expect(empty).toContain('還沒有帳本')
  })

  it.each([
    ['2026-06-01', '2026-06-07', '2026 年 6/1 至 6/7'],
    ['2026-12-30', '2027-01-03', '2026 年 12/30 至 2027 年 1/3'],
    ['2026-06-01', '2026-06-01', '2026 年 6/1'],
    ['2026-06-01', null, '2026 年 6/1 起'],
    [null, '2026-06-07', '至 2026 年 6/7'],
  ])('writes the year on the page of a ledger: %s, %s', async (start, end, expected) => {
    expect(words(await ledger(trip('帳本', start, end)))).toContain(expected)
  })
})
