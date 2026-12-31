import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ApprovalStatus, Currency } from '@/types/database'

/** While a repayment waits: what is still owed to me stays in sight, and the form that records another one says to wait. */
const db = vi.hoisted(() => ({ me: 'me', tables: {} as Record<string, unknown> }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }), notFound: () => { throw new Error('404') } }))
vi.mock('@/lib/actions/expenses', () => ({}))
// As if every 記錄我已付款 had been pressed
vi.mock('@/components/balance/RecordSettlementButton', async importActual => {
  const { SettlementForm } = await importActual<typeof import('@/components/balance/RecordSettlementButton')>()
  return { RecordSettlementButton: (props: React.ComponentProps<typeof SettlementForm>) => <SettlementForm {...props} storageKey="k" onClose={() => {}} onStartOver={() => {}} /> }
})
vi.mock('@/lib/supabase/server', () => ({
  getAuthUser: async () => ({ id: db.me }),
  createClient: async () => ({
    from: () => ledgerQuery({ trip: db.tables.trips, members: db.tables.trip_members as unknown[], expenses: db.tables.expenses as unknown[] }),
    rpc: async () => ({ data: [], error: null }),
  }),
}))

import { ledgerQuery } from '../fake-ledger.mjs'
import BalancePage from '@/app/(app)/trips/[id]/balance/page'
import { settlementLine } from '@/lib/utils/settlement-line'
import { buildSettlementView, type LedgerRecord } from '@/lib/utils/settlement-view'

const NAMES: Record<string, string> = { me: '林小華', mei: '張小美', fen: '王淑芬', ming: '陳大明', guest: '周子晴' }
let seq = 0
const row = (kind: 'expense' | 'settlement', paid_by: string, shares: Record<string, number>, currency: Currency, approval_status: ApprovalStatus): LedgerRecord => {
  const id = `x${++seq}`
  return {
    id, kind, paid_by, currency, title: `費用${seq}`, paid_at: '2026-07-01T04:00:00Z', created_at: `2026-07-01T04:00:00.${String(seq).padStart(6, '0')}Z`,
    amount: Object.values(shares).reduce((a, b) => a + b, 0),
    expense_splits: Object.entries(shares).map(([user_id, amount]) => ({ expense_id: id, user_id, amount, approval_status })),
  }
}
const spend = (paidBy: string, shares: Record<string, number>, currency: Currency = 'TWD') => row('expense', paidBy, shares, currency, 'approved')
const waits = (from: string, to: string, amount: number, currency: Currency = 'TWD') => row('settlement', from, { [to]: amount }, currency, 'pending')

const line = (me: string, records: LedgerRecord[]) => {
  const view = buildSettlementView({ records, memberIds: Object.keys(NAMES), meId: me, foreignCurrency: 'JPY', exchangeRate: 0.2 })
  const { text, amountTWD, tone, notes } = settlementLine(view, me, id => NAMES[id])
  return { tone, says: [{ text, amountTWD }, ...notes].map(n => (n.amountTWD === null ? n.text : `${n.text} ${n.amountTWD}`)) }
}
async function balance(me: string, records: LedgerRecord[]) {
  db.me = me
  db.tables.expenses = records
  db.tables.trips = { id: 't1', name: '旅行', type: 'travel', foreign_currency: 'JPY', exchange_rate: 0.2 }
  const page = renderToStaticMarkup(await BalancePage({ params: Promise.resolve({ id: 't1' }) }))
  const plain = (markup: string) => markup.replace(/<[^>]+>/g, '').replace(/\s+/g, '')
  return { page: plain(page.replace(/<form[\s\S]*?<\/form>/g, '')), forms: (page.match(/<form[\s\S]*?<\/form>/g) ?? []).map(plain) }
}
beforeEach(() => {
  db.tables.trip_members = Object.entries(NAMES).map(([id, display_name]) => ({ user_id: id, profiles: { id, display_name, offline_trip_id: id === 'guest' ? 't1' : null } }))
})

describe('the line on the ledger page, for somebody who gets money and paid somebody else', () => {
  const owed = () => spend('me', { mei: 1000 })

  it('one to wait for: who gives me how much, and who has to confirm', () => {
    expect(line('me', [owed(), waits('me', 'fen', 300)])).toEqual({ tone: 'gain', says: ['張小美要給你 1000', '已付給王淑芬，等對方確認 300', '確認後會重新計算'] })
  })
  it('two to wait for: both by name', () => {
    expect(line('me', [owed(), waits('me', 'fen', 300), waits('me', 'ming', 200)]).says)
      .toEqual(['張小美要給你 1000', '已付給王淑芬、陳大明，等他們確認 500', '確認後會重新計算'])
  })
  it('three: how many', () => {
    expect(line('me', [owed(), waits('me', 'fen', 300), waits('me', 'ming', 200), waits('me', 'mei', 100)]).says[1]).toBe('已付給 3 人，等他們確認 600')
  })
  it('several owe me, one of them a 臨時成員, in a foreign currency', () => {
    expect(line('me', [spend('me', { mei: 5000, guest: 2500 }, 'JPY'), waits('me', 'fen', 1500, 'JPY')]).says)
      .toEqual(['2 人要給你 1500', '已付給王淑芬，等對方確認 300', '確認後會重新計算'])
  })
  it.each([
    ['nobody', [], ['張小美要給你 1000']],
    ['only I', [waits('me', 'fen', 300)], ['張小美要給你 1000', '已付給王淑芬，等對方確認 300', '確認後會重新計算']],
    ['only somebody else, to me', [waits('ming', 'me', 200)], ['陳大明已付給你，等你確認 200', '確認後會重新計算']],
    ['both: what is owed is left out as well', [waits('me', 'fen', 300), waits('ming', 'me', 200)],
      ['已付給王淑芬，等對方確認 300', '陳大明已付給你，等你確認 200', '確認後會重新計算']],
  ] as [string, LedgerRecord[], string[]][])('who paid too much: %s', (_, more, says) => {
    expect(line('me', [owed(), ...more]).says).toEqual(says)
  })
  it('I paid too much, and was paid part of what I am owed: that stays', () => {
    expect(line('me', [owed(), waits('me', 'fen', 300), waits('mei', 'me', 400)]).says)
      .toEqual(['張小美要給你 600', '已付給王淑芬，等對方確認 300', '張小美已付給你，等你確認 400', '確認後會重新計算'])
  })
  it('everybody else reads what they did before', () => {
    const records = [owed(), waits('me', 'fen', 300)]
    expect(line('mei', records).says).toEqual(['你要給林小華 1000'])
    expect(line('fen', records).says).toEqual(['林小華已付給你，等你確認 300'])
    expect(line('ming', records).says).toEqual(['你已結清'])
  })
  it('a repayment to oneself changes nothing that is owed, and is named last, to that person only', () => {
    const to = (id: string) => [waits(id, id, 300), waits(id, id, 50, 'JPY')]
    expect(line('me', [owed(), ...to('me')]).says).toEqual(['張小美要給你 1000', '有 2 筆自己還自己的還款等你確認，不影響欠款'])
    expect(line('me', [owed(), ...to('mei')]).says).toEqual(['張小美要給你 1000'])
    expect(line('me', [owed(), waits('me', 'fen', 300), ...to('me')]).says)
      .toEqual(['張小美要給你 1000', '已付給王淑芬，等對方確認 300', '確認後會重新計算', '有 2 筆自己還自己的還款等你確認，不影響欠款'])
  })
})

describe('the form that records a payment', () => {
  const HINT = /先等[^。]*。現在付[^。]*。/
  const debt = () => spend('mei', { me: 2000 })

  it.each([
    ['one', [['fen', 800]], '先等王淑芬確認，再看這筆要不要付。'],
    ['two', [['fen', 800], ['ming', 300]], '先等王淑芬、陳大明確認，再看這筆要不要付。'],
  ] as [string, [string, number][], string][])('%s to wait for: the words of the page, and why; still sends', async (_, sent, words) => {
    const { page, forms } = await balance('me', [debt(), ...sent.map(([to, amount]) => waits('me', to, amount))])
    expect(page).toContain(words)
    expect(forms).toHaveLength(1)
    expect(forms[0]).toContain(`還款給張小美取消${words}現在付可能會多付。`)
    expect(forms[0]).toMatch(/記錄我已付款$/)
  })
  it('in a foreign currency', async () => {
    const { forms } = await balance('me', [spend('mei', { me: 10000 }, 'JPY'), waits('me', 'fen', 4000, 'JPY')])
    expect(forms[0]).toContain('先等王淑芬確認，再看這筆要不要付。現在付可能會多付。')
  })
  it('to a 臨時成員', async () => {
    const { forms } = await balance('me', [spend('guest', { me: 2000 }), waits('me', 'fen', 800)])
    expect(forms[0]).toMatch(/還款給周子晴取消先等王淑芬確認/)
  })
  it('a 臨時成員 pays me and has paid somebody else', async () => {
    const { page, forms } = await balance('me', [spend('me', { guest: 2000 }), waits('guest', 'fen', 800)])
    expect(page).toContain('先等王淑芬確認')
    expect(forms[0]).toMatch(/周子晴還款給你取消先等王淑芬確認，再看這筆要不要付。/)
  })
  it.each([
    ['nothing waits', []],
    ['what waits is part of this very debt', [waits('me', 'mei', 500)]],
    ['a repayment to oneself', [waits('me', 'me', 500)]],
    ['somebody else waits', [waits('ming', 'fen', 500)]],
  ])('%s: no hint', async (_, more) => {
    const { page, forms } = await balance('me', [debt(), ...more])
    expect(forms).toHaveLength(1)
    expect(forms[0]).not.toMatch(HINT)
    expect(forms[0]).not.toMatch(/先等|多付/)
    expect(page.split('全員流向')[0]).not.toContain('先等')
  })
  it('who gets the money or only looks on has no form', async () => {
    const records = [debt(), waits('me', 'fen', 800)]
    for (const reader of ['mei', 'fen', 'ming']) expect((await balance(reader, records)).forms).toEqual([])
  })
})
