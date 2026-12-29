// One ledger, everywhere its debts are shown: both pages, the amount the
// repayment form starts with, /api/app/trips/[id] and the notice 全部結清.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ApprovalStatus, Currency } from '@/types/database'

const ME = '00000000-0000-4000-8000-00000000000a', MEI = '00000000-0000-4000-8000-00000000000b', FEN = '00000000-0000-4000-8000-00000000000c'
const TRIP = '00000000-0000-4000-8000-0000000000ff'
const NAMES: Record<string, string> = { [ME]: '林小華', [MEI]: '張小美', [FEN]: '王淑芬' }
const db = vi.hoisted(() => ({ me: '', trip: {} as Record<string, unknown>, expenses: [] as unknown[], members: [] as unknown[] }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }), notFound: () => { throw new Error('404') } }))
vi.mock('@/lib/actions/expenses', () => ({}))
vi.mock('@/lib/actions/trips', () => ({ fetchForeignRates: async () => ({}), deleteTripAction: async () => {} }))
vi.mock('@/lib/actions/members', () => ({}))
vi.mock('@/lib/site-url', () => ({ getRequestSiteUrl: async () => 'https://example.com' }))
vi.mock('@/components/trips/TripMembers', () => ({ TripMembers: () => null }))
vi.mock('@/components/expenses/AddExpenseModal', () => ({ AddExpenseModal: () => null }))
vi.mock('@/components/expenses/ExpenseList', () => ({ ExpenseList: () => null }))
vi.mock('@/components/balance/RecordSettlementButton', () => ({ RecordSettlementButton: (p: { suggestedTWD: number }) => <i>{`[form ${p.suggestedTWD}]`}</i> }))
vi.mock('@/lib/avatars', () => ({ loadTripPhotos: async () => ({}) }))
vi.mock('@/lib/supabase/server', () => ({
  getAuthUser: async () => ({ id: db.me }),
  createClient: async () => ({
    from(table: string) {
      const data = table === 'expenses' ? db.expenses : table === 'trip_members' ? db.members : db.trip
      const query = {
        select: () => query, eq: () => query, order: () => query, single: () => query,
        maybeSingle: async () => ({ data: { ...db.trip, members: db.members, member_count: [{ count: db.members.length }], expenses: db.expenses, expense_count: [{ count: db.expenses.length }] }, error: null }),
        then: (ok: (r: unknown) => unknown) => Promise.resolve({ data, error: null }).then(ok),
      }
      return query
    },
    rpc: async () => ({ data: [], error: null }),
  }),
}))

import BalancePage from '@/app/(app)/trips/[id]/balance/page'
import TripPage from '@/app/(app)/trips/[id]/page'
import { loadAppLedger } from '@/lib/app-ledger'
import { allSettledNotices, type NoticeRecord } from '@/lib/notify'

let seq = 0
const row = (kind: 'expense' | 'settlement', paid_by: string, shares: Record<string, number>, currency: Currency, approval_status: ApprovalStatus) => {
  const id = `x${String(++seq).padStart(4, '0')}`
  return {
    id, kind, paid_by, created_by: paid_by, trip_id: TRIP, currency, title: id, paid_at: '2026-07-01T04:00:00Z', created_at: `2026-07-01T04:00:00.${id.slice(1)}Z`,
    amount: Math.round(Object.values(shares).reduce((a, b) => a + b, 0) * 100) / 100,
    expense_splits: Object.entries(shares).map(([user_id, amount]) => ({ expense_id: id, user_id, amount, approval_status })),
  }
}
const spend = (paidBy: string, shares: Record<string, number>, currency: Currency = 'TWD') => row('expense', paidBy, shares, currency, 'approved')
const repay = (from: string, to: string, amount: number, status: ApprovalStatus = 'approved', currency: Currency = 'TWD') => row('settlement', from, { [to]: amount }, currency, status)
const text = (markup: string) => markup.replace(/<span aria-hidden="true"[^>]*><span[^>]*>.<\/span><\/span>/gu, '').replace(/<[^>]+>/g, '').replace(/\s+/g, '')

async function everywhere(me: string, expenses: ReturnType<typeof row>[], fx: [Currency, number] | null) {
  db.me = me
  db.expenses = expenses
  db.trip = { id: TRIP, name: '旅行', type: 'travel', created_by: 'x', invite_token: 'x', start_date: null, end_date: null, foreign_currency: fx?.[0] ?? null, exchange_rate: fx?.[1] ?? null }
  const params = Promise.resolve({ id: TRIP })
  const ledger = text(renderToStaticMarkup(await TripPage({ params })))
  const balance = text(renderToStaticMarkup(await BalancePage({ params })))
  const app = (await loadAppLedger(TRIP))!.settlement!
  const notices = allSettledNotices(me, expenses.at(-1) as unknown as NoticeRecord,
    { name: '旅行', foreign_currency: fx?.[0] ?? null, exchange_rate: fx?.[1] ?? null, records: expenses },
    new Map(Object.entries(NAMES).map(([id, name]) => [id, { name, reachable: true }])))
  return { ledger: ledger.slice(ledger.indexOf('設定') + 2, ledger.indexOf('，看結算')).replace(/^1日圓=NT\$0\.2187/, ''), cards: balance.slice(0, balance.indexOf('金額怎麼算')), form: /\[form([\d.]+)\]/.exec(balance)?.[1], app, notices }
}

beforeEach(() => {
  db.members = Object.entries(NAMES).map(([id, display_name]) => ({ user_id: id, profiles: { id, display_name, offline_trip_id: null, deleted_at: null, created_at: '' } }))
})

describe('the same debts everywhere', () => {
  const cases: [string, ReturnType<typeof row>[], [Currency, number] | null, number][] = [
    ['100 for three', [spend(MEI, { [ME]: 33.33, [MEI]: 33.34, [FEN]: 33.33 })], null, 33],
    ['half a dollar', [spend(MEI, { [ME]: 100.5 })], null, 101],
    ['several expenses', [spend(MEI, { [ME]: 33.33, [MEI]: 33.34, [FEN]: 33.33 }), spend(FEN, { [ME]: 66.67, [FEN]: 66.66, [MEI]: 66.67 }), spend(MEI, { [ME]: 12.5, [MEI]: 12.5 })], null, 0],
    ['yen', [spend(MEI, { [ME]: 334, [MEI]: 333, [FEN]: 333 }, 'JPY')], ['JPY', 0.2187], 73],
  ]
  it.each(cases)('%s: before, waiting for a confirmation, settled', async (_, debts, fx, first) => {
    const records = [...debts]
    const before = await everywhere(ME, records, fx)
    const pay = before.app.view.transfers
    const mine = pay.filter(t => t.from === ME)
    expect(pay.every(t => Number.isInteger(t.amountTWD))).toBe(true)
    if (first) expect(mine.map(t => t.amountTWD)).toEqual([first])
    const total = mine.reduce((s, t) => s + t.amountTWD, 0)
    expect(before.app.line.amountTWD).toBe(total)
    expect(before.ledger).toContain(`NT$${total}`)
    expect(before.form).toBe(String(mine[0].amountTWD))
    for (const t of mine) expect(before.cards).toContain(`NT$${t.amountTWD}`)
    expect(before.cards).not.toMatch(/NT\$[\d,]*\.\d/)
    expect(before.ledger).not.toMatch(/NT\$[\d,]*\.\d/)
    expect(before.notices).toBeNull()

    const waiting = await everywhere(ME, [...records, ...pay.map(t => repay(t.from, t.to, t.amountTWD, 'pending'))], fx)
    expect(waiting.form).toBeUndefined()
    expect(waiting.ledger).toMatch(/等(對方|他們)確認NT\$/)
    expect([waiting.app.view.status, waiting.notices]).toEqual(['open', null])

    for (const currency of ['TWD', ...(fx ? [fx[0]] : [])] as Currency[]) {
      const done = [...records, ...pay.map(t => repay(t.from, t.to, currency === 'TWD' ? t.amountTWD : Math.round(t.amountTWD / fx![1]), 'approved', currency))]
      for (const who of [ME, MEI, FEN]) {
        const after = await everywhere(who, done, fx)
        expect(after.ledger).toBe('你已結清')
        expect(after.cards).toContain('大家都結清了')
        expect(after.app.view.status).toBe('allSettled')
        expect(after.app.line.text).toBe('你已結清')
        expect(after.notices).toHaveLength(2)
      }
    }
  })
})
