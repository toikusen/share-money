import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ApprovalStatus, Currency } from '@/types/database'

const db = vi.hoisted(() => ({ me: 'me', tables: {} as Record<string, unknown> }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }), notFound: () => { throw new Error('404') } }))
vi.mock('@/lib/actions/expenses', () => ({}))
vi.mock('@/lib/actions/trips', () => ({ fetchForeignRates: async () => ({}), deleteTripAction: async () => {} }))
vi.mock('@/lib/actions/members', () => ({}))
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

/** Both pages of the same ledger, as `me` sees them; of the ledger page only the line about me. */
async function pages(me: string, expenses: unknown[], fx: [Currency, number] | null) {
  db.me = me
  db.tables.expenses = expenses
  db.tables.trips = { id: 't1', name: '旅行', type: 'travel', created_by: 'x', invite_token: 'x', start_date: null, end_date: null, foreign_currency: fx?.[0] ?? null, exchange_rate: fx?.[1] ?? null }
  const params = Promise.resolve({ id: 't1' })
  const ledger = text(renderToStaticMarkup(await TripPage({ params })))
  return {
    balance: text(renderToStaticMarkup(await BalancePage({ params }))),
    ledger: ledger.slice(ledger.indexOf('設定') + 2, ledger.indexOf('，看結算')).replace(/^1.*=NT\$[\d.]+(?=[^\d.])/, ''),
  }
}

const NAMES = { me: '林小華', mei: '張小美', fen: '王淑芬', ming: '陳大明', hao: '許家豪', rong: '吳佩蓉', qi: '林佳琪' }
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
      expect(ledger).toContain('你已結清')
      expect(ledger).not.toMatch(/要給|確認/)
    }
  })

  it.each([
    ['two people: worded for each side', ['me', 'mei'], '零頭NT$0.11，不用再付', '少收NT$0.11，是換算零頭'],
    ['three people: no direction', ['me', 'mei', 'fen'], '剩下NT$0.11，是換算零頭，不用處理', '剩下NT$0.11，是換算零頭，不用處理'],
  ] as [string, (keyof typeof NAMES)[], string, string][])('writes the leftover out on the balance page only, %s', async (_, members, payer, receiver) => {
    setMembers(...members)
    const rows = [spend('mei', { me: 100.27 }), repay('me', 'mei', 458, 'JPY')]
    for (const [who, words] of [['me', payer], ['mei', receiver]]) {
      const { balance, ledger } = await pages(who, rows, ['JPY', 0.2187])
      expect(balance.indexOf(words)).toBeGreaterThan(-1)
      expect(balance.indexOf(words)).toBeLessThan(balance.indexOf('金額怎麼算'))
      expect(ledger).toBe('你已結清')
    }
  })

  it('only pending repayments left: both pages say who has to confirm, in TWD and foreign ledgers', async () => {
    for (const [rows, fx] of [
      [[spend('me', { me: 100 }), repay('me', 'mei', 300, 'TWD', 'pending')], null],
      [[spend('mei', { me: 800 }), repay('me', 'mei', 800, 'TWD', 'pending')], null],
      [[spend('mei', { me: 99.9 }), repay('me', 'mei', 457, 'JPY', 'pending')], ['JPY', 0.2187]],
    ] as [unknown[], [Currency, number] | null][]) {
      for (const who of ['me', 'mei']) {
        const { balance, ledger } = await pages(who, rows, fx)
        expect(balance).toMatch(/確認收款/)
        expect(balance).not.toContain('結清了')
        expect(ledger).toMatch(who === 'me' ? /^已付給張小美，等對方確認NT\$/ : /^林小華已付給你，等你確認NT\$/)
        expect(ledger).not.toMatch(/已結清|要給/)
      }
    }
  })

  it('equal amounts: both pages pair me with the same person', async () => {
    setMembers('me', 'mei', 'fen', 'ming')
    for (const to of ['mei', 'fen']) {
      const rows = [spend('mei', { me: 50, ming: 50 }), spend('fen', { me: 50, ming: 50 }), repay('me', to, 100, 'TWD', 'pending')]
      const { balance, ledger } = await pages('me', rows, null)
      // Paid the person the pairing does not name: the ledger page asks to wait
      expect(/要給|先等/.test(ledger), to).toBe(balance.includes('記錄我已付款'))
      expect(ledger.includes('先等'), to).toBe(balance.includes('先等'))
    }
  })

  it('pending keeps money I sent apart from money I received', async () => {
    const sent = repay('me', 'mei', 300, 'TWD', 'pending')
    const received = repay('fen', 'me', 200, 'TWD', 'pending')
    const debt = spend('mei', { me: 300 })
    expect((await pages('me', [debt, sent], null)).ledger).toBe('已付給張小美，等對方確認NT$300')
    expect((await pages('me', [received], null)).ledger).toBe('王淑芬已付給你，等你確認NT$200')
    expect((await pages('me', [debt, sent, received], null)).ledger).toBe('已付給張小美，等對方確認NT$300王淑芬已付給你，等你確認NT$200')
  })

  it('no overpayment warning for a conversion difference, but still for a real one', async () => {
    const rows = (paid: number) => [spend('mei', { me: 99.9 }), spend('fen', { me: 50 }), repay('me', 'mei', paid, 'JPY', 'pending')]
    expect((await pages('me', rows(457), ['JPY', 0.2187])).balance).not.toContain('以免多付')
    expect((await pages('me', rows(465), ['JPY', 0.2187])).balance).toContain('以免多付')
  })

  describe('money sent to somebody the pairing does not name, still to be confirmed', () => {
    // As `seven` in tests/browser/ledger-ui.mjs. Once 許家豪 confirms, 陳大明 is even and 許家豪 gets 800 more, not 2,000.
    const seven = () => {
      setMembers('me', 'mei', 'ming', 'fen', 'hao', 'rong', 'qi')
      return [
        spend('mei', { me: 2800, fen: 1000, qi: 500 }), spend('hao', { ming: 1200, rong: 800 }),
        repay('me', 'mei', 800), repay('me', 'mei', 500, 'TWD', 'pending'), repay('ming', 'hao', 1200, 'TWD', 'pending'),
      ]
    }
    const parts = (balance: string) => {
      const [flow, calc] = [balance.indexOf('全員流向'), balance.indexOf('金額怎麼算')]
      return { cards: balance.slice(0, flow), flow: balance.slice(flow, calc) }
    }

    it('the payer is told to wait, on both pages', async () => {
      const { balance, ledger } = await pages('ming', seven(), null)
      expect(ledger).toBe('先等許家豪確認你付的錢NT$1,200確認後，付款對象和金額可能會變')
      expect(parts(balance).cards).toContain('你付給許家豪的錢還在等確認，請等確認後再付其他款項，以免多付。')
      expect(parts(balance).cards).toContain('先等許家豪確認，再看這筆要不要付。')
      expect(parts(balance).flow).toContain('你NT$1,200先等許家豪確認')
    })

    it('the receiver sees no total that will turn out wrong, on both pages', async () => {
      const { balance, ledger } = await pages('hao', seven(), null)
      expect(ledger).toBe('陳大明已付給你，等你確認NT$1,200確認後會重新計算')
      expect(parts(balance).cards).toContain('陳大明付給你的錢還在等你確認。確認後會重新計算，付款對象和金額可能會變。')
      expect(parts(balance).flow).toContain('付給你確認後會重新計算待確認NT$1,200')
      expect(balance).not.toMatch(/要收NT\$2,000/)
    })

    it('everybody else: the payment that waits is not counted as unpaid, 張小美 still gets 3,000', async () => {
      for (const who of ['me', 'mei', 'rong']) {
        const { flow } = parts((await pages(who, seven(), null)).balance)
        expect(flow).toContain('7人，還有5筆沒付，1筆先等確認，2筆待確認')
        expect(flow).toContain('確認後，付款對象和金額可能會變。')
        expect(flow).toContain('陳大明NT$1,200先等許家豪確認')
        expect(flow).toContain('還要收NT$3,000另有待確認NT$500')
        expect(flow).not.toContain('NT$2,000')
      }
      expect((await pages('mei', seven(), null)).ledger).toBe('3人要給你NT$3,000林小華已付給你，等你確認NT$500付款的人可能會變')
      expect((await pages('me', seven(), null)).ledger).toBe('你要給張小美NT$1,500已付給張小美，等對方確認NT$500')
    })

    it('owes 2,000 and sent 800 of it to somebody else', async () => {
      const rows = [spend('mei', { me: 2000 }), repay('me', 'fen', 800, 'TWD', 'pending')]
      const mine = await pages('me', rows, null)
      expect(mine.ledger).toBe('先等王淑芬確認你付的錢NT$800確認後，付款對象和金額可能會變')
      expect(parts(mine.balance).cards).toContain('先等王淑芬確認，再看這筆要不要付。')
      expect(parts(mine.balance).flow).toContain('3人，1筆先等確認，1筆待確認')
      const receiver = await pages('fen', rows, null)
      expect(receiver.ledger).toBe('林小華已付給你，等你確認NT$800')
      expect(parts(receiver.balance).flow).toContain('付給你待確認NT$800')
      expect((await pages('mei', rows, null)).ledger).toBe('林小華要給你NT$2,000付款的人可能會變')
    })

    it('a payment within what is owed keeps nobody waiting', async () => {
      const { balance, ledger } = await pages('me', [spend('mei', { me: 2000 }), spend('fen', { me: 300 }), repay('me', 'mei', 800, 'TWD', 'pending')], null)
      expect(ledger).toBe('你要給2人NT$1,500已付給張小美，等對方確認NT$800')
      expect(balance).not.toMatch(/先等|重新計算|可能會變/)
    })
  })

  it('both pages show the same debt, in whole dollars', async () => {
    for (const [owed, asked] of [[0.5, 1], [850.4, 850], [850.5, 851]]) {
      const { balance, ledger } = await pages('me', [spend('mei', { me: owed })], null)
      expect(balance).toContain(`你要給張小美NT$${asked}記錄`)
      expect(ledger).toBe(`你要給張小美NT$${asked}`)
    }
    const small = await pages('me', [spend('mei', { me: 0.3 })], null)
    expect(small.ledger).toBe('你已結清')
    expect(small.balance).toContain('剩下NT$0.30，是取整數的零頭，不用處理')
  })

  it('several people: how many and how much together', async () => {
    expect((await pages('me', [spend('mei', { me: 1200 }), spend('fen', { me: 800 })], null)).ledger).toBe('你要給2人NT$2,000')
    expect((await pages('me', [spend('me', { mei: 1200, fen: 800 })], null)).ledger).toBe('2人要給你NT$2,000')
  })

  it('an unreadable amount: the ledger page says so instead of 你已結清', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const bad = { ...spend('mei', { me: 100 }), amount: null }
    db.me = 'me'
    db.tables.expenses = [bad]
    db.tables.trips = { id: 't1', name: '旅行', type: 'travel', created_by: 'x', invite_token: 'x', start_date: null, end_date: null, foreign_currency: null, exchange_rate: null }
    const page = text(renderToStaticMarkup(await TripPage({ params: Promise.resolve({ id: 't1' }) })))
    expect(page).toContain('結算金額算不出來')
    expect(page).not.toMatch(/已結清|NT\$/)
    log.mockRestore()
  })
})
