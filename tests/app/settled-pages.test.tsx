import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ApprovalStatus, Currency } from '@/types/database'

const db = vi.hoisted(() => ({ me: 'me', tables: {} as Record<string, unknown> }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }), notFound: () => { throw new Error('404') } }))
vi.mock('@/lib/actions/expenses', () => ({}))
vi.mock('@/lib/actions/trips', () => ({ fetchForeignRates: async () => ({}), deleteTripAction: async () => {} }))
vi.mock('@/lib/site-url', () => ({ getRequestSiteUrl: async () => 'https://example.com' }))
vi.mock('@/components/trips/TripMembers', () => ({ TripMembers: () => null }))
vi.mock('@/components/trips/TripCurrencyEditor', () => ({ TripCurrencyEditor: () => null }))
vi.mock('@/components/expenses/AddExpenseModal', () => ({ AddExpenseModal: () => null }))
vi.mock('@/components/expenses/ExpenseList', () => ({ ExpenseList: () => null }))
vi.mock('@/lib/supabase/server', () => ({
  getAuthUser: async () => ({ id: db.me }),
  createClient: async () => ({
    from(table: string) {
      // Newest first only where the page asks for it, as in the real queries
      const result = { data: db.tables[table], error: null }
      const query = { select: () => query, eq: () => query, order: () => { if (table === 'expenses') result.data = [...db.tables.expenses as unknown[]].reverse(); return query }, single: () => query, then: (ok: (r: unknown) => unknown) => Promise.resolve(result).then(ok) }
      return query
    },
    rpc: async () => ({ data: [], error: null }),
  }),
}))

import BalancePage from '@/app/(app)/trips/[id]/balance/page'
import TripPage from '@/app/(app)/trips/[id]/page'

let seq = 0
const row = (kind: string, paid_by: string, shares: Record<string, number>, currency: Currency, approval_status: ApprovalStatus) => {
  const id = `x${++seq}`
  return {
    id, kind, paid_by, currency, title: `費用${seq}`, paid_at: '2026-07-01T04:00:00Z', created_at: `2026-07-01T04:00:00.${String(seq).padStart(6, '0')}Z`,
    amount: Object.values(shares).reduce((a, b) => a + b, 0),
    expense_splits: Object.entries(shares).map(([user_id, amount]) => ({ expense_id: id, user_id, amount, approval_status })),
  }
}
const spend = (paidBy: string, shares: Record<string, number>, currency: Currency = 'TWD') => row('expense', paidBy, shares, currency, 'approved')
const repay = (from: string, to: string, amount: number, currency: Currency = 'TWD', status: ApprovalStatus = 'approved') => row('settlement', from, { [to]: amount }, currency, status)

const text = (markup: string) => markup
  .replace(/<span aria-hidden="true"[^>]*><span[^>]*>.<\/span><\/span>/gu, '')
  .replace(/<[^>]+>/g, '').replace(/\s+/g, '')

/** Both pages of the same ledger, as `me` sees them; the ledger page only from 目前結算 on. */
async function pages(me: string, expenses: unknown[], fx: [Currency, number] | null) {
  db.me = me
  db.tables.expenses = expenses
  db.tables.trips = { id: 't1', name: '旅行', type: 'travel', created_by: 'x', invite_token: 'x', start_date: null, end_date: null, foreign_currency: fx?.[0] ?? null, exchange_rate: fx?.[1] ?? null }
  const params = Promise.resolve({ id: 't1' })
  const ledger = text(renderToStaticMarkup(await TripPage({ params })))
  return {
    balance: text(renderToStaticMarkup(await BalancePage({ params }))),
    ledger: ledger.slice(ledger.indexOf('目前結算'), ledger.indexOf('結算帳目')),
  }
}

const NAMES = { me: '林小華', mei: '張小美', fen: '王淑芬', ming: '陳大明' }
const setMembers = (...ids: (keyof typeof NAMES)[]) => {
  db.tables.trip_members = ids.map(id => ({ user_id: id, profiles: { id, display_name: NAMES[id], offline_trip_id: null } }))
}
beforeEach(() => setMembers('me', 'mei', 'fen'))

describe('ledger page and balance page agree', () => {
  it.each([
    ['JPY', 0.2187, 458, [spend('mei', { me: 100.2 })]],
    ['KRW', 0.0234, 4282, [spend('mei', { me: 100.21 })]],
    // 1 VND is far below a cent, so only a rate change (0.0012 before) leaves something
    ['VND', 0.0013, 300, [104, 104, 104].map(vnd => spend('mei', { me: vnd }, 'VND'))],
    ['USD', 32.15, 3.12, [spend('mei', { me: 100.2 })]],
  ] as [Currency, number, number, unknown[]][])('%s: settled for both sides once the suggested amount is confirmed', async (currency, rate, paid, debts) => {
    const rows = [...debts, repay('me', 'mei', paid, currency)]
    for (const who of ['me', 'mei']) {
      const { balance, ledger } = await pages(who, rows, [currency, rate])
      expect(balance).toContain('大家都結清了')
      expect(balance).not.toMatch(/還要付|還能收回/)
      expect(ledger).toContain('已結清')
      expect(ledger).not.toMatch(/應付|應收|待確認/)
    }
  })

  it.each([
    ['two people: worded for each side', ['me', 'mei'], '零頭NT$0.11，不用再付', '少收NT$0.11，是換算零頭'],
    ['three people: no direction', ['me', 'mei', 'fen'], '剩下NT$0.11，是換算零頭，不用處理', '剩下NT$0.11，是換算零頭，不用處理'],
  ] as [string, (keyof typeof NAMES)[], string, string][])('writes the leftover out on both pages, %s', async (_, members, payer, receiver) => {
    setMembers(...members)
    const rows = [spend('mei', { me: 100.27 }), repay('me', 'mei', 458, 'JPY')]
    for (const [who, words] of [['me', payer], ['mei', receiver]]) {
      const { balance, ledger } = await pages(who, rows, ['JPY', 0.2187])
      expect(balance.indexOf(words)).toBeGreaterThan(-1)
      expect(balance.indexOf(words)).toBeLessThan(balance.indexOf('金額怎麼算'))
      expect(ledger).toContain(words)
    }
  })

  it('only pending repayments left: both pages say 待確認, in TWD and foreign ledgers', async () => {
    for (const [rows, fx] of [
      [[spend('me', { me: 100 }), repay('me', 'mei', 300, 'TWD', 'pending')], null],
      [[spend('mei', { me: 800 }), repay('me', 'mei', 800, 'TWD', 'pending')], null],
      [[spend('mei', { me: 99.9 }), repay('me', 'mei', 457, 'JPY', 'pending')], ['JPY', 0.2187]],
    ] as [unknown[], [Currency, number] | null][]) {
      for (const who of ['me', 'mei']) {
        const { balance, ledger } = await pages(who, rows, fx)
        expect(balance).toMatch(/確認收款/)
        expect(balance).not.toContain('結清了')
        expect(ledger).toContain('待確認')
        expect(ledger).not.toMatch(/已結清|應付|應收/)
      }
    }
  })

  it('equal amounts: both pages pair me with the same person', async () => {
    setMembers('me', 'mei', 'fen', 'ming')
    for (const to of ['mei', 'fen']) {
      const rows = [spend('mei', { me: 50, ming: 50 }), spend('fen', { me: 50, ming: 50 }), repay('me', to, 100, 'TWD', 'pending')]
      const { balance, ledger } = await pages('me', rows, null)
      expect(ledger.includes('待確認'), to).toBe(!balance.includes('記錄我已付款'))
    }
  })

  it('待確認 keeps money I sent apart from money I received', async () => {
    const sent = repay('me', 'mei', 300, 'TWD', 'pending')
    const received = repay('fen', 'me', 200, 'TWD', 'pending')
    const debt = spend('mei', { me: 300 })
    expect((await pages('me', [debt, sent], null)).ledger).toBe('目前結算·待確認NT$300')
    expect((await pages('me', [received], null)).ledger).toBe('目前結算·待確認NT$200')
    expect((await pages('me', [debt, sent, received], null)).ledger).toBe('目前結算·待確認付出NT$300收到NT$200')
  })

  it('no overpayment warning for a conversion difference, but still for a real one', async () => {
    const rows = (paid: number) => [spend('mei', { me: 99.9 }), spend('fen', { me: 50 }), repay('me', 'mei', paid, 'JPY', 'pending')]
    expect((await pages('me', rows(457), ['JPY', 0.2187])).balance).not.toContain('以免多付')
    expect((await pages('me', rows(460), ['JPY', 0.2187])).balance).toContain('以免多付')
  })

  it('a TWD ledger shows a debt below NT$1 to the cent on both pages', async () => {
    for (const owed of [0.5, 0.3]) {
      const { balance, ledger } = await pages('me', [spend('mei', { me: owed })], null)
      expect(balance).toContain(`你要給張小美NT$${owed.toFixed(2)}`)
      expect(ledger).toContain(`你應付NT$${owed.toFixed(2)}`)
    }
    expect((await pages('me', [spend('mei', { me: 850.4 })], null)).ledger).toContain('你應付NT$850')
  })
})
