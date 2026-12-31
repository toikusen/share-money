import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ApprovalStatus, Currency } from '@/types/database'

const { db, write } = vi.hoisted(() => ({ db: { tables: {} as Record<string, unknown> }, write: vi.fn() }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }), notFound: () => { throw new Error('404') } }))
vi.mock('@/lib/write', async original => ({ ...await original<object>(), write }))
vi.mock('@/lib/actions/expenses', () => ({}))
vi.mock('@/lib/actions/trips', () => ({ fetchForeignRates: async () => ({}) }))
vi.mock('@/lib/actions/members', () => ({}))
vi.mock('@/lib/site-url', () => ({ getRequestSiteUrl: async () => 'https://example.com' }))
vi.mock('@/components/trips/TripMembers', () => ({ TripMembers: () => null }))
vi.mock('@/components/trips/TripSettings', () => ({ TripSettings: () => null }))
vi.mock('@/components/expenses/AddExpenseModal', () => ({ AddExpenseModal: () => null }))
vi.mock('@/components/expenses/ExpenseList', () => ({ ExpenseList: () => null }))
vi.mock('@/lib/supabase/server', () => ({
  getAuthUser: async () => ({ id: 'me' }),
  createClient: async () => ({
    from: () => ledgerQuery({ trip: db.tables.trips, members: db.tables.trip_members as unknown[], expenses: db.tables.expenses as unknown[] }),
    rpc: async () => ({ data: [], error: null }),
  }),
}))

import { ledgerQuery } from '../fake-ledger.mjs'
import BalancePage from '@/app/(app)/trips/[id]/balance/page'
import TripPage from '@/app/(app)/trips/[id]/page'
import { mergeCalls, Review } from '@/components/trips/MergeMember'
import { allSettledNotices, type NoticeMembers, type NoticeRecord } from '@/lib/notify'
import { createMergeSession } from '@/lib/utils/merge-session'
import { mergeAmounts } from '@/lib/utils/merge-amounts'
import { mergeError, type MergeReviewData } from '@/lib/utils/member-merge'
import { buildSettlementView, type LedgerRecord } from '@/lib/utils/settlement-view'

let seq = 0
const row = (kind: 'expense' | 'settlement', paid_by: string, shares: Record<string, number>, currency: Currency, approval_status: ApprovalStatus) => {
  const id = `x${++seq}`
  const at = `2026-07-01T04:00:00.${String(seq).padStart(6, '0')}Z`
  return {
    id, trip_id: 't1', kind, paid_by, created_by: paid_by, currency, title: `費用${seq}`, paid_at: at, created_at: at,
    amount: Object.values(shares).reduce((a, b) => a + b, 0),
    expense_splits: Object.entries(shares).map(([user_id, amount]) => ({ expense_id: id, user_id, amount, approval_status })),
  }
}
type Row = ReturnType<typeof row>
const spend = (from: string, shares: Record<string, number>, currency: Currency = 'TWD', status: ApprovalStatus = 'approved') => row('expense', from, shares, currency, status)
const repay = (from: string, to: string, amount: number, currency: Currency = 'TWD', status: ApprovalStatus = 'approved') => row('settlement', from, { [to]: amount }, currency, status)

const NAMES = { me: '林小華', dad: '爸爸', wang: '王大明', mei: '張小美' }
const IDS = Object.keys(NAMES)
const text = (markup: string) => markup
  .replace(/<span aria-hidden="true"[^>]*><span[^>]*>.<\/span><\/span>/gu, '')
  .replace(/<[^>]+>/g, '').replace(/\s+/g, '')

type Rate = number | null
async function pages(expenses: Row[], rate: Rate) {
  db.tables.expenses = expenses
  db.tables.trips = { id: 't1', name: '旅行', type: 'travel', created_by: 'x', invite_token: 'x', start_date: null, end_date: null, foreign_currency: 'JPY', exchange_rate: rate }
  const params = Promise.resolve({ id: 't1' })
  return { balance: text(renderToStaticMarkup(await BalancePage({ params }))), ledger: text(renderToStaticMarkup(await TripPage({ params }))) }
}

const previewOf = (records: Row[], rate: Rate): MergeReviewData => ({
  version: 'v', choices: {}, expenses: [], settlements: [], expense_count: 1, exchangeRate: rate,
  amounts: mergeAmounts({ records, memberIds: IDS, exchangeRate: rate, offlineId: 'dad', userId: 'me', preview: { expenses: [], choices: {} } }),
})
async function merging(records: Row[], rate: Rate) {
  const merge = vi.fn(async () => ({ offlineName: '爸爸' }))
  const session = createMergeSession({ fetchPreview: async () => ({ preview: previewOf(records, rate) }), merge, thrown: sent => mergeError(null, sent), onStale() {} })
  await session.load()
  const markup = renderToStaticMarkup(<Review session={session} offline={{ id: 'dad', name: '爸爸' }} target={{ id: 'me', name: '林小華', boundTo: null }}
    members={IDS.map(id => ({ id, name: NAMES[id as keyof typeof NAMES] }))} currentUserId="me" isPending={false} confirmLabel="合併吧" onConfirm={() => {}} onBack={() => {}} />)
  const button = markup.match(/<button[^>]*>合併吧<\/button>/)?.[0] ?? ''
  const merged = await session.confirm()
  return { text: text(markup), blocked: / disabled=""/.test(button), merged, asked: merge.mock.calls.length }
}

const people: NoticeMembers = new Map(IDS.map(id => [id, { name: id, reachable: id !== 'dad', gone: id === 'dad' }]))
const settledNotice = (records: Row[], rate: Rate) =>
  allSettledNotices('mei', records.at(-1) as unknown as NoticeRecord, { name: '旅行', foreign_currency: 'JPY', exchange_rate: rate, records: records as unknown as LedgerRecord[] }, people)

beforeEach(() => {
  write.mockReset()
  db.tables.trip_members = Object.entries(NAMES).map(([id, display_name]) => ({ user_id: id, profiles: { id, display_name, offline_trip_id: id === 'dad' ? 't1' : null, deleted_at: null } }))
})

const WARNING = '匯率沒有填好'
const NO_RATES: [string, Rate][] = [['null', null], ['0', 0], ['empty', '' as unknown as number], ['left out', undefined as unknown as null], ['NaN', NaN], ['"NaN"', 'NaN' as unknown as number], ['text', 'x' as unknown as number]]

// Settled at 1:1, so only the rule keeps 全部結清 from being sent
const COUNTED: [string, () => Row[]][] = [
  ['an expense', () => [spend('mei', { me: 1000 }, 'JPY'), repay('me', 'mei', 1000)]],
  ['a confirmed repayment', () => [spend('mei', { me: 1000 }), repay('me', 'mei', 1000, 'JPY')]],
]
const pending = () => [spend('mei', { me: 5000 }), repay('me', 'mei', 1000, 'JPY', 'pending')]
const refused = () => [spend('mei', { me: 1000 }), repay('me', 'mei', 700, 'JPY', 'rejected'), repay('me', 'mei', 1000)]

describe.each(NO_RATES)('the rate is %s', (_, rate) => {
  describe.each([...COUNTED, ['a waiting repayment', pending] as [string, () => Row[]]])('the foreign money is %s', (_, records) => {
    it('both pages warn', async () => {
      const { balance, ledger } = await pages(records(), rate)
      expect(balance).toContain(WARNING)
      expect(ledger).toContain(WARNING)
    })
    it('the merge can be looked at, with the warning, but not confirmed', async () => {
      const shown = await merging(records(), rate)
      expect(shown.text).toContain('外幣暫時當成一比一計算')
      expect(shown.text).toContain('現在不能合併。請先到帳本的「設定」更新匯率')
      expect([shown.blocked, shown.merged, shown.asked]).toEqual([true, null, 0])
    })
    it('nobody is told that everything is settled', () => expect(settledNotice(records(), rate)).toBeNull())
  })

  it('what waits is written as recorded, on every page', async () => {
    const { balance, ledger } = await pages(pending(), rate)
    expect(balance).toContain('待確認¥1,000')
    expect(balance).toContain('有¥1,000等確認')
    expect(ledger).toContain('已付給張小美，等對方確認（¥1,000）')
    const { text: merge } = await merging([spend('mei', { me: 5000 }), repay('dad', 'mei', 1000, 'JPY', 'pending')], rate)
    expect(merge).toContain('付出的¥1,000等確認')
    for (const t of [balance, ledger, merge]) expect(t).not.toMatch(/NT\$1,000(?!\d)/)
  })

  it('a refused one needs no rate: no warning, no block, and settled is settled', async () => {
    const { balance, ledger } = await pages(refused(), rate)
    expect(balance + ledger).not.toContain('匯率沒有')
    expect(await merging(refused(), rate)).toMatchObject({ blocked: false, merged: '爸爸', text: expect.not.stringContaining('匯率') })
    expect(settledNotice(refused(), rate)?.[0].payload.title).toBe('全部結清')
  })
})

describe('with a rate nothing of this shows', () => {
  it.each([...COUNTED, ['a waiting repayment', pending] as [string, () => Row[]]])('%s', async (_, records) => {
    const { balance, ledger } = await pages(records(), 0.2)
    expect(balance + ledger).not.toContain('匯率沒有')
    expect(await merging(records(), 0.2)).toMatchObject({ blocked: false, merged: '爸爸', text: expect.not.stringContaining('匯率') })
  })
  it('what waits is in TWD', async () => {
    const { balance, ledger } = await pages(pending(), 0.2)
    expect(balance).toContain('待確認NT$200')
    expect(balance).toContain('其中NT$200等確認')
    expect(ledger).toContain('已付給張小美，等對方確認NT$200')
    expect((await merging([spend('mei', { me: 5000 }), repay('dad', 'mei', 1000, 'JPY', 'pending')], 0.2)).text).toContain('付出的NT$200等確認')
  })
  it('settled is told', () => expect(settledNotice([spend('mei', { me: 200 }), repay('me', 'mei', 1000, 'JPY')], 0.2)?.[0].payload.title).toBe('全部結清'))
})

describe('without a rate, several that wait', () => {
  it('of two people, one in TWD: neither gets lost', async () => {
    const { balance, ledger } = await pages([repay('wang', 'me', 200, 'TWD', 'pending'), repay('mei', 'me', 1000, 'JPY', 'pending')], null)
    expect(ledger).toContain('2人已付給你，等你確認（NT$200＋¥1,000）')
    expect(balance).toMatch(/付給你待確認NT\$200＋¥1,000/)
    expect(balance).toContain('張小美已付給你¥1,000')
  })
  it('of one person: added up per currency, always in the same order, without an estimate', async () => {
    const both = [repay('me', 'mei', 600, 'JPY', 'pending'), repay('me', 'mei', 200, 'TWD', 'pending'), repay('me', 'mei', 400, 'JPY', 'pending')]
    for (const rows of [both, [...both].reverse()]) {
      const { balance } = await pages(rows, 0)
      expect(balance).toContain('你已付給張小美NT$200＋¥1,000等張小美確認')
      expect(balance).not.toContain('約1,200')
    }
  })
  it('only TWD waits, next to foreign expenses: as before', async () => {
    const view = buildSettlementView({ records: [spend('mei', { me: 5000 }, 'JPY'), repay('me', 'mei', 1000, 'TWD', 'pending')] as unknown as LedgerRecord[], memberIds: IDS, meId: 'me', foreignCurrency: 'JPY', exchangeRate: null })
    expect(view.mine[0]).toMatchObject({ pendingTWD: 1000, remainingTWD: 4000 })
    expect(JSON.stringify(view)).not.toContain('pendingIn')
  })
})

describe('a merge refused because the rate is gone by now', () => {
  it('shows the new preview, which cannot be confirmed either', async () => {
    const previews = [previewOf([spend('mei', { me: 10 })], null), previewOf(pending(), null)]
    const merge = vi.fn(async () => mergeError({ message: 'RATE_MISSING' }, false))
    const session = createMergeSession({ fetchPreview: async () => ({ preview: previews.shift()! }), merge, thrown: sent => mergeError(null, sent), onStale() {} })
    await session.load()
    expect(await session.confirm()).toBeNull()
    expect(session.getState()).toMatchObject({ merging: false, outdated: null, error: null, preview: { amounts: { rateMissing: true } } })
    expect(await session.confirm()).toBeNull()
    expect(merge).toHaveBeenCalledTimes(1)
  })
})

it('the merge sends the rate of the preview on screen', async () => {
  write.mockResolvedValue({ offlineName: '爸爸' })
  await mergeCalls('t1', 'dad', 'me').merge({ ...previewOf([], null), exchangeRate: 0.2187 })
  expect(write).toHaveBeenCalledWith('mergeOfflineMember', 't1', 'dad', 'me', 'v', {}, 0.2187)
})
