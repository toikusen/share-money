import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ApprovalStatus, Currency } from '@/types/database'

/** Repayments to oneself: the ledger page, the balance page, the app and the list 待確認還款 say the same about them. */
const TRIP = '00000000-0000-4000-8000-0000000000ff'
const db = vi.hoisted(() => ({ me: 'me', rate: null as number | null, rows: [] as Row[], deleted: [] as string[], guests: [] as string[], unread: [] as string[] }))
type Row = { id: string; kind: string; paid_by: string; created_by?: string; amount: number; currency: Currency; paid_at: string; expense_splits: { user_id: string; amount: number; approval_status: ApprovalStatus }[] }

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }), notFound: () => { throw new Error('404') } }))
vi.mock('@/lib/actions/expenses', () => ({}))
vi.mock('@/lib/actions/trips', () => ({ fetchForeignRates: async () => ({}), deleteTripAction: async () => {} }))
vi.mock('@/lib/actions/members', () => ({}))
vi.mock('@/lib/site-url', () => ({ getRequestSiteUrl: async () => 'https://example.com' }))
vi.mock('@/components/trips/TripMembers', () => ({ TripMembers: () => null }))
vi.mock('@/components/expenses/AddExpenseModal', () => ({ AddExpenseModal: () => null }))
vi.mock('@/lib/avatars', () => ({ loadTripPhotos: async () => ({}) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  getAuthUser: async () => ({ id: db.me }),
  createClient: async () => ({
    from: (table: string) => (table === 'expense_splits' ? waitingForMe() : ledgerQuery({
      trip: { id: TRIP, name: '旅行', type: 'travel', created_by: 'x', invite_token: 'x', start_date: null, end_date: null, foreign_currency: 'JPY', exchange_rate: db.rate },
      members: Object.entries(NAMES).map(([id, display_name]) => ({ user_id: id, profiles: { id, display_name, offline_trip_id: db.guests.includes(id) ? TRIP : null, ...(!db.unread.includes(id) && { deleted_at: db.deleted.includes(id) ? '2026-08-01T00:00:00Z' : null }) } })),
      expenses: db.rows,
    })),
    rpc: async () => ({ data: [], error: null }),
  }),
}))

import { ledgerQuery } from '../fake-ledger.mjs'
import BalancePage from '@/app/(app)/trips/[id]/balance/page'
import TripPage from '@/app/(app)/trips/[id]/page'
import { SettlementResult } from '@/components/balance/SettlementResult'
import { ExpenseDetailModal } from '@/components/expenses/ExpenseDetailModal'
import { loadAppLedger } from '@/lib/app-ledger'
import { allSettledNotices, appMessage, type NoticeMembers, type NoticeRecord } from '@/lib/notify'
import { getPendingSettlements } from '@/lib/reviews'

const NAMES: Record<string, string> = { me: '林小華', mei: '張小美', fen: '王淑芬', ming: '陳大明' }

function waitingForMe() {
  const data = db.rows.filter(r => r.kind === 'settlement' && r.expense_splits.some(s => s.user_id === db.me && s.approval_status === 'pending'))
    .map(r => ({ expense_id: r.id, settlement: { ...r, trip_id: TRIP, trip: { name: '旅行' }, payer: { display_name: NAMES[r.paid_by] } } }))
  const query = { select: () => query, eq: () => query, order: () => query, then: (ok: (r: unknown) => unknown) => Promise.resolve({ data, count: data.length, error: null }).then(ok) }
  return query
}

let seq = 0
const row = (kind: string, paid_by: string, shares: Record<string, number>, currency: Currency, approval_status: ApprovalStatus): Row & Record<string, unknown> => {
  const id = `x${++seq}`
  return {
    id, kind, paid_by, created_by: paid_by, version: 1, note: null, currency, title: '晚餐', paid_at: '2026-07-01T04:00:00Z', created_at: `2026-07-01T04:00:00.${String(seq).padStart(6, '0')}Z`,
    amount: Object.values(shares).reduce((a, b) => a + b, 0),
    expense_splits: Object.entries(shares).map(([user_id, amount]) => ({ expense_id: id, user_id, amount, approval_status })),
  }
}
const spend = (from: string, shares: Record<string, number>) => row('expense', from, shares, 'TWD', 'approved')
const repay = (from: string, to: string, amount: number, status: ApprovalStatus = 'approved', currency: Currency = 'TWD') => row('settlement', from, { [to]: amount }, currency, status)

const text = (markup: string) => markup
  .replace(/<span aria-hidden="true"[^>]*><span[^>]*>.<\/span><\/span>/gu, '')
  .replace(/<[^>]+>/g, '').replace(/\s+/g, '')
async function everywhere(me: string, rows: Row[]) {
  db.me = me
  db.rows = rows
  const params = Promise.resolve({ id: TRIP })
  const ledger = text(renderToStaticMarkup(await TripPage({ params })))
  const balancePage = renderToStaticMarkup(await BalancePage({ params }))
  const { settlement, rateMissing } = (await loadAppLedger(TRIP))!
  const { view, line } = settlement!
  const personOf = (id: string) => ({ id, name: NAMES[id], guest: false, self: id === me, photo: null })
  return {
    line: ledger.slice(ledger.indexOf('設定') + 2, ledger.indexOf('，看結算')).replace(/^1.*=NT\$[\d.]+(?=[^\d.])/, ''),
    list: ledger.slice(ledger.indexOf('還款紀錄')),
    card: text(balancePage).split(/全員流向|金額怎麼算/)[0],
    toReview: balancePage.includes('href="/review"'),
    app: { line: [line, ...line.notes].map(n => `${n.text}${n.amountTWD === null ? '' : `NT$${n.amountTWD.toLocaleString('en-US')}`}`).join('').replace(/\s/g, ''), view, rateMissing,
      card: text(renderToStaticMarkup(<SettlementResult view={view} meId={me} everyone={Object.keys(NAMES)} personOf={personOf} estimate={() => null} confirm={<p>請到網站確認收款。</p>} />)) },
    waiting: await getPendingSettlements(),
    warned: [ledger, text(balancePage)].map(t => t.includes('匯率沒有填好')),
  }
}
beforeEach(() => { Object.assign(db, { rate: 0.2, deleted: [], guests: [], unread: [] }) })

const settled = () => [spend('mei', { me: 800 }), repay('me', 'mei', 800)]
const MINE = (n: number) => `有${n}筆自己還自己的還款等你確認，不影響欠款`
const OTHERS = (n: number) => `有${n}筆自己還自己的還款還沒確認，不影響欠款`

describe('settled but for repayments to oneself', () => {
  it('mine: settled everywhere, next to as many as the list asks me about', async () => {
    for (const n of [1, 2]) {
      const own = [repay('me', 'me', 300, 'pending'), repay('me', 'me', 900, 'pending', 'JPY')].slice(0, n)
      const { line, card, toReview, app, waiting, list } = await everywhere('me', [...settled(), ...own])
      expect(waiting.map(w => w.self)).toEqual(own.map(() => true))
      expect(line).toBe(`你已結清${MINE(n)}`)
      expect(app.line).toBe(line)
      for (const shown of [card, app.card]) {
        expect(shown).toContain(`大家都結清了這本帳沒有未付的款項。${MINE(n)}。`)
        expect(shown).not.toContain('待確認的款項')
      }
      expect(toReview).toBe(true)
      expect(app.card).toContain('請到網站確認收款。')
      expect(list.match(/你還給自己/g)).toHaveLength(n)
      expect(list.match(/等你確認/g)).toHaveLength(n)
    }
  })
  it('of somebody else: they are asked, I am not', async () => {
    const { line, card, toReview, app, waiting } = await everywhere('me', [...settled(), repay('fen', 'fen', 300, 'pending')])
    expect(waiting).toEqual([])
    expect([line, app.line]).toEqual(['你已結清', '你已結清'])
    for (const shown of [card, app.card]) expect(shown).toContain(`這本帳沒有未付的款項。${OTHERS(1)}。`)
    expect(toReview).toBe(false)
  })
  it.each(['approved', 'rejected'] as const)('%s: nothing waits, the words are those of a ledger without it', async status => {
    const without = await everywhere('me', settled())
    const { line, card, app, waiting, list } = await everywhere('me', [...settled(), repay('me', 'me', 300, status)])
    expect(waiting).toEqual([])
    expect([line, card, app.line, app.card]).toEqual([without.line, without.card, without.line, without.app.card])
    expect(card).toContain('這本帳沒有未付或待確認的款項。')
    expect(list).toContain('你還給自己')
  })
})

it.each([
  ['I owe', () => [spend('mei', { me: 33.5, fen: 33.5 })]],
  ['others owe me', () => [spend('me', { mei: 1000 }), repay('mei', 'me', 400, 'pending')]],
  ['only others are left', () => [spend('mei', { fen: 70 })]],
] as [string, () => Row[]][])('%s: the same amounts with one that waits, is confirmed or deleted; only the waiting one is named', async (_, make) => {
  const rows = make()
  const deleted = await everywhere('me', rows)
  for (const status of ['pending', 'approved'] as const) {
    const now = await everywhere('me', [...rows, repay('me', 'me', 300, status)])
    const more = status === 'pending' ? MINE(1) : ''
    expect(now.line).toBe(deleted.line + more)
    expect(now.app.line).toBe(now.line)
    expect(now.card.replace(`${MINE(1)}。查看並處理`, '')).toBe(deleted.card)
    expect(now.card.includes(MINE(1))).toBe(status === 'pending')
    expect({ ...now.app.view, payments: null }).toEqual({ ...deleted.app.view, payments: null })
    expect(now.waiting).toHaveLength(deleted.waiting.length + (status === 'pending' ? 1 : 0))
  }
})

it('without a rate, a foreign one is no reason to warn, nor to ask for cents', async () => {
  db.rate = null
  for (const status of ['pending', 'approved'] as const) {
    const { line, warned, app } = await everywhere('mei', [spend('mei', { me: 100.4 }), repay('me', 'me', 900, status, 'JPY')])
    expect(line).toBe('林小華要給你NT$100')
    expect([...warned, app.rateMissing]).toEqual([false, false, false])
  }
})

it('both sent too much: ledger page and app name no total that will change', async () => {
  const { line, app } = await everywhere('me', [spend('me', { mei: 1000 }), repay('me', 'fen', 300, 'pending'), repay('ming', 'me', 200, 'pending')])
  expect(line).toBe('已付給王淑芬，等對方確認NT$300陳大明已付給你，等你確認NT$200確認後會重新計算')
  expect(app.line).toBe(line)
})

/** What the others are told once everything is settled: on the website's push, and on the iPhone */
function notice(rows: Row[]) {
  const members: NoticeMembers = new Map(Object.entries(NAMES).map(([id, name]) => {
    const gone = db.deleted.includes(id) || db.guests.includes(id)
    return [id, { name, reachable: !gone, ...(gone && { gone }) }]
  }))
  const [first] = allSettledNotices('me', rows[1] as unknown as NoticeRecord, { name: '待確認', foreign_currency: 'JPY', exchange_rate: db.rate, records: rows as never }, members) ?? []
  return first && [first.payload.body, appMessage(first.payload).body]
}
const ALL_DONE = ['「待確認」沒有未付或待確認的款項了', '有一本帳沒有未付或待確認的款項了。']

describe('the notice 全部結清 says what the page says', () => {
  it('nothing about confirmations while one to oneself waits, whoever it is', () => {
    for (const id of ['me', 'fen']) {
      expect(notice([...settled(), repay(id, id, 300, 'pending')])).toEqual(['「待確認」沒有未付的款項了', '有一本帳沒有未付的款項了。'])
    }
  })
  it('as before when none waits', () => {
    for (const more of [[], [repay('fen', 'fen', 300)], [repay('fen', 'fen', 300, 'rejected')]]) expect(notice([...settled(), ...more])).toEqual(ALL_DONE)
  })
  it('is not sent as long as something is open, as before', () => {
    expect(notice([...settled(), repay('fen', 'mei', 300, 'pending'), repay('fen', 'fen', 300, 'pending')])).toBeUndefined()
  })
})

describe('one to oneself of a deleted account', () => {
  const left = (created_by?: string) => ({ ...repay('fen', 'fen', 300, 'pending'), created_by })
  const shown = async (rows: Row[]) => {
    const { card, app, list, line } = await everywhere('me', rows)
    const history = text(renderToStaticMarkup(await BalancePage({ params: Promise.resolve({ id: TRIP }) }))).split('查看付款紀錄')[1]
    return { card, appCard: app.card, line, list, history }
  }

  it('that nobody can answer or delete waits for nobody, on any page', async () => {
    db.deleted = ['fen']
    const rows = [...settled(), left('fen')]
    const { card, appCard, line, list, history } = await shown(rows)
    for (const c of [card, appCard]) expect(c).toContain('大家都結清了這本帳沒有未付或待確認的款項。')
    expect(line).toBe('你已結清')
    for (const part of [card, appCard, list, history]) expect(part).not.toMatch(/還沒確認|等王淑芬確認|確不確認|自己還自己的還款/)
    // Still on record, among those that are done with
    expect(list).toMatch(/已處理2筆.*王淑芬還給自己NT\$300.*合併成員後變成自己還自己，不影響欠款/)
    expect(history).toContain('王淑芬還給自己NT$300。合併成員後變成自己還自己，不影響欠款。')
    expect(notice(rows)).toEqual(ALL_DONE)
  })
  it.each(['deleted', 'guests'] as const)('nor when whoever recorded it cannot either: %s', async how => {
    db.deleted = ['fen']
    db[how] = [...db[how], 'ming']
    const { card, list } = await shown([...settled(), left('ming')])
    expect(card).toContain('沒有未付或待確認的款項。')
    expect(list).not.toContain('等王淑芬確認')
  })
  it('the details read like the row', () => {
    const row = { ...left('fen'), title: '還款', note: null, version: 1, payer: null } as never
    const details = (gone: boolean) => text(renderToStaticMarkup(<ExpenseDetailModal tripId={TRIP} expense={row} currentUserId="me" status={null} onEdit={null} canDelete={false} onClose={() => {}}
      members={Object.entries(NAMES).map(([id, display_name]) => ({ id, display_name, created_at: '', deleted_at: gone && id === 'fen' ? '2026-08-01T00:00:00Z' : null }))} />))
    expect(details(true)).toContain('變成自己還自己，不影響欠款')
    expect(details(true)).not.toContain('確不確認')
    expect(details(false)).toContain('確不確認都不影響欠款')
  })
  it.each([
    ['whoever recorded it can still delete it', () => { db.deleted = ['fen'] }, 'mei'],
    ['who recorded it is not known', () => { db.deleted = ['fen'] }, undefined],
    ['who recorded it is not in the ledger', () => { db.deleted = ['fen'] }, 'somebody'],
    ['the receiver is still there', () => { db.deleted = ['ming'] }, 'ming'],
    ['whether the account was deleted could not be read', () => { db.unread = ['fen'] }, 'fen'],
  ])('is still said to wait: %s', async (_, prepare, creator) => {
    prepare()
    const { card, appCard, list, history } = await shown([...settled(), left(creator)])
    for (const c of [card, appCard]) expect(c).toContain(`這本帳沒有未付的款項。${OTHERS(1)}。`)
    expect(list).toContain('等王淑芬確認')
    expect(history).toContain('還沒確認')
  })
  it('a repayment to somebody else who deleted the account stays open', async () => {
    db.deleted = ['fen']
    const { card } = await shown([...settled(), { ...repay('mei', 'fen', 300, 'pending'), created_by: 'fen' }])
    expect(card).not.toContain('大家都結清了')
  })
})
