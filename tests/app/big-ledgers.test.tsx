// Ledgers longer than the database gives in one list (max_rows): every amount
// is the one worked out here from all the rows, or there is none.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'

type Expense = { id: string; paid_by: string; amount: number; expense_splits: { user_id: string; amount: number }[] } & Record<string, unknown>
const db = vi.hoisted(() => ({
  me: '', trip: {} as Record<string, unknown> | null, expenses: [] as Expense[], members: [] as Record<string, unknown>[],
  /** The limit; what the database was asked, one after the other; and what happens before it answers */
  max: 1000, asked: [] as string[], before: (() => {}) as (ask: number) => void | { error: unknown },
  /** Of the list 待確認還款: how often it was asked, and which time fails */
  listed: 0, failing: 0, shown: [] as string[],
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }), notFound: () => { throw new Error('404') } }))
vi.mock('@/lib/actions/expenses', () => ({}))
vi.mock('@/lib/actions/trips', () => ({ fetchForeignRates: async () => ({}), deleteTripAction: async () => {} }))
vi.mock('@/lib/actions/members', () => ({}))
vi.mock('@/lib/site-url', () => ({ getRequestSiteUrl: async () => 'https://example.com' }))
vi.mock('@/components/trips/TripMembers', () => ({ TripMembers: () => null }))
vi.mock('@/components/expenses/AddExpenseModal', () => ({ AddExpenseModal: () => null }))
vi.mock('@/components/expenses/ExpenseList', () => ({ ExpenseList: (p: { expenses: { id: string }[] }) => { db.shown = p.expenses.map(e => e.id); return null } }))
vi.mock('@/components/balance/RecordSettlementButton', () => ({ RecordSettlementButton: (p: { suggestedTWD: number }) => <i>{`[form ${p.suggestedTWD}]`}</i> }))
vi.mock('@/lib/avatars', () => ({ loadTripPhotos: async () => ({}) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  getAuthUser: async () => ({ id: db.me }),
  createClient: async () => ({ from: (table: string) => (table === 'expense_splits' ? waitingForMe() : theLedger()), rpc: async () => ({ data: [], error: null }) }),
}))

import { ledgerQuery, ledgerRow } from '../fake-ledger.mjs'
import BalancePage from '@/app/(app)/trips/[id]/balance/page'
import TripPage from '@/app/(app)/trips/[id]/page'
import { loadAppLedger } from '@/lib/app-ledger'
import { allSettledNotices, type NoticeLedger, type NoticeRecord } from '@/lib/notify'
import { getPendingSettlements } from '@/lib/reviews'

const TRIP = '00000000-0000-4000-8000-0000000000ff'
const person = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const [ME, MEI] = [person(1), person(2)]

function theLedger() {
  const ledger = () => ({ trip: db.trip!, members: db.members, expenses: db.expenses, max: db.max })
  return ledgerQuery(ledger(), (asked: URLSearchParams) => {
    db.asked.push(asked.get('select')!)
    const failure = db.before(db.asked.length)
    return failure ? { data: null, ...failure } : { data: db.trip && ledgerRow(asked, ledger()), error: null }
  })
}
function waitingForMe() {
  let after = ''
  const query = {
    select: () => query, eq: () => query, order: () => query, gt: (_: string, id: string) => { after = id; return query },
    then: (ok: (r: unknown) => unknown) => {
      const rows = db.expenses.filter(e => e.id > after).sort((a, b) => a.id.localeCompare(b.id))
      const answer = ++db.listed === db.failing ? { data: null, count: null, error: { message: 'gone' } }
        : { data: rows.slice(0, db.max).map(e => ({ expense_id: e.id, settlement: { ...e, trip: { name: '旅行' }, payer: { display_name: '張小美' } } })), count: rows.length, error: null }
      return Promise.resolve(answer).then(ok)
    },
  }
  return query
}

let seed = 7
const random = (below: number) => { seed = (seed * 48271) % 2147483647; return seed % below }

/** Everybody shares everything; in whole dollars, so that what is owed can be added up by hand. */
function spend(n: number, people = 2): Expense {
  const paid_by = person(1 + random(people)), id = person(1_000_000 + random(900_000) * 10_000 + n)
  const shares = Array.from({ length: people }, (_, i) => ({ expense_id: id, user_id: person(i + 1), amount: 1 + random(50), approval_status: 'approved' }))
  // Three at a time, so that neither time tells them apart
  const at = new Date(Date.UTC(2026, 0, 1) + Math.floor(n / 3) * 60_000).toISOString()
  return { id, kind: 'expense', title: `第 ${n} 筆`, currency: 'TWD', paid_by, created_by: paid_by, trip_id: TRIP, paid_at: at, created_at: at, note: null, version: 1, amount: shares.reduce((sum, s) => sum + s.amount, 0), expense_splits: shares }
}
const setLedger = (expenses: number, people = 2) => {
  db.members = Array.from({ length: people }, (_, i) => ({ user_id: person(i + 1), joined_at: `2026-01-01T00:00:00.${String(i).padStart(6, '0')}Z`, profiles: { id: person(i + 1), display_name: ['林小華', '張小美'][i] ?? `第${i + 1}人`, offline_trip_id: null, deleted_at: null } }))
  db.expenses = Array.from({ length: expenses }, (_, n) => spend(n, people))
}
/** Paid less own shares, over every row there is */
const netOf = (user: string) => db.expenses.reduce((net, e) => net + (e.paid_by === user ? e.amount : 0) - (e.expense_splits.find(s => s.user_id === user)?.amount ?? 0), 0)

const params = Promise.resolve({ id: TRIP })
const text = (markup: string) => markup.replace(/<[^>]+>/g, '').replace(/\s+/g, '')
async function everywhere() {
  const ledger = text(renderToStaticMarkup(await TripPage({ params })))
  const balance = text(renderToStaticMarkup(await BalancePage({ params })))
  const app = (await loadAppLedger(TRIP))!
  return { ledger, balance, form: Number(/\[form([\d.]+)\]/.exec(balance)?.[1]), app }
}

beforeEach(() => {
  Object.assign(db, { me: ME, max: 1000, asked: [], before: () => {}, listed: 0, failing: 0, shown: [] })
  db.trip = { id: TRIP, name: '旅行', type: 'travel', created_by: 'x', invite_token: 'x', start_date: null, end_date: null, foreign_currency: null, exchange_rate: null }
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

/** Reads as the one who owes, so that there is a form as well */
async function expectAllOfIt() {
  const net = netOf(ME)
  db.me = net > 0 ? MEI : ME
  const { ledger, balance, form, app } = await everywhere()
  const owed = Math.abs(net), says = `NT$${owed.toLocaleString('en-US')}`
  expect(owed).toBeGreaterThan(0)
  expect({ form, app: app.settlement!.view.transfers.map(t => t.amountTWD), line: app.settlement!.line.amountTWD }).toEqual({ form: owed, app: [owed], line: owed })
  expect(ledger).toContain(says)
  expect(balance).toContain(says)
  // Newest first, each once
  const order = [...db.expenses].sort((a, b) => String(b.paid_at).localeCompare(String(a.paid_at)) || a.id.localeCompare(b.id)).map(e => e.id)
  expect(app.expenses.map(e => e.id)).toEqual(order)
  expect(db.shown).toEqual(order)
}

describe('all of a long ledger is counted, on both pages, in the form and in the app', () => {
  it('1,100 expenses', async () => { setLedger(1100); await expectAllOfIt() })

  // Whatever the limit is: nothing here knows 1,000
  it.each([1000, 250, 7])('around a limit of %i', async max => {
    db.max = max
    for (const expenses of [max - 1, max, max + 1, 2 * max, 2 * max + 1]) { setLedger(expenses); await expectAllOfIt() }
  })
  it('fewer expenses than the limit, more shares', async () => {
    setLedger(300, 5)
    await everywhere()
    expect(db.asked).toHaveLength(3)
    const { breakdowns } = (await loadAppLedger(TRIP))!.settlement!.view
    expect(Object.fromEntries(breakdowns.map(b => [b.userId, b.netTWD]))).toEqual(Object.fromEntries(db.members.map(m => [m.user_id, netOf(String(m.user_id))])))
  })
  it('more members than the limit, and one expense shared by as many as the limit', async () => {
    db.max = 7
    setLedger(20, 7)
    const people = (await loadAppLedger(TRIP))!
    expect(people.expenses.map(e => e.expense_splits.length)).toEqual(Array(20).fill(7))
    db.members.push(...[8, 9].map(n => ({ user_id: person(n), joined_at: '2026-01-02', profiles: { id: person(n), display_name: `第${n}人` } })))
    expect((await loadAppLedger(TRIP))!.members.map(m => m.id)).toEqual(db.members.map(m => m.user_id))
  })
  it('the notice 全部結清: only when all of it is paid', () => {
    setLedger(1100)
    const [from, to] = netOf(ME) < 0 ? [ME, MEI] : [MEI, ME]
    const last = spend(2000)
    const repaid = (amount: number) => ({ ...last, kind: 'settlement', paid_by: from, created_by: from, amount, expense_splits: [{ expense_id: last.id, user_id: to, amount, approval_status: 'approved' }] })
    const notices = (amount: number) => {
      const record = repaid(amount)
      return allSettledNotices(to, record as unknown as NoticeRecord, { name: '旅行', foreign_currency: null, exchange_rate: null, records: [...db.expenses, record] } as unknown as NoticeLedger,
        new Map([ME, MEI].map(id => [id, { name: id, reachable: true }])))
    }
    expect(notices(Math.abs(netOf(ME)) - 1)).toBeNull()
    expect(notices(Math.abs(netOf(ME)))).toHaveLength(1)
  })
})

describe('a short ledger', () => {
  it('is still one question, without anything the app did not get before', async () => {
    setLedger(150, 4)
    const app = (await loadAppLedger(TRIP))!
    expect(db.asked).toHaveLength(1)
    expect(Object.keys(app.trip)).toEqual(Object.keys(db.trip!))
    expect(app.expenses[0]).toEqual(db.expenses.find(e => e.id === app.expenses[0].id))
  })
  it('that is not there, or not mine', async () => {
    db.trip = null
    await expect(TripPage({ params })).rejects.toThrow('404')
    await expect(BalancePage({ params })).rejects.toThrow('404')
    expect(await loadAppLedger(TRIP)).toBeNull()
  })
})

describe('no amount and no form when it cannot be read to the end', () => {
  const nowhere = async () => {
    for (const read of [() => TripPage({ params }), () => BalancePage({ params })]) { db.asked = []; await expect(read()).rejects.toThrow('無法載入帳本') }
    db.asked = []
    await expect(loadAppLedger(TRIP)).rejects.toBeDefined()
  }
  it('the second question fails', async () => {
    setLedger(1100)
    db.before = ask => (ask === 2 ? { error: { message: 'canceling statement due to statement timeout' } } : undefined)
    await nowhere()
  })
  it('it grows faster than it can be read', async () => {
    db.max = 7
    setLedger(20)
    db.before = () => { setLedger(db.expenses.length * 2) }
    for (const read of [() => TripPage({ params }), () => BalancePage({ params })]) { db.asked = []; setLedger(20); await expect(read()).rejects.toThrow('無法載入帳本') }
  })
  it('the shares of one expense are cut short, in a short ledger and in a long one', async () => {
    db.max = 7
    for (const expenses of [3, 20]) { setLedger(expenses, 8); await nowhere() }
  })
  it('a limit of nothing', async () => { db.max = 0; setLedger(3); await nowhere() })
})

describe('read while others write', () => {
  it('one more, one less, or a page more: as it is at the last question', async () => {
    db.max = 7
    for (const change of [() => { db.expenses.push(spend(999)) }, () => { db.expenses.splice(3, 1) }, () => { for (let i = 0; i < 9; i++) db.expenses.push(spend(1000 + i)) }]) {
      setLedger(14); db.asked = []
      db.before = ask => { if (ask === 2) change() }
      const app = (await loadAppLedger(TRIP))!
      expect(app.expenses.map(e => e.id).sort()).toEqual(db.expenses.map(e => e.id).sort())
      expect(Math.abs(app.settlement!.view.breakdowns[0].netTWD)).toBe(Math.abs(netOf(ME)))
    }
  })
  it('the limit is lowered in between', async () => {
    db.max = 10
    setLedger(25)
    db.before = ask => { if (ask === 2) db.max = 6 }
    expect((await loadAppLedger(TRIP))!.expenses).toHaveLength(25)
  })
})

describe('待確認還款', () => {
  it.each([6, 7, 8, 14, 15])('all %i of them with a limit of 7, newest first', async count => {
    db.max = 7
    setLedger(count)
    const list = await getPendingSettlements()
    expect(list.map(s => s.id).sort()).toEqual(db.expenses.map(e => e.id).sort())
    expect(list.map(s => s.paidAt)).toEqual(list.map(s => s.paidAt).sort().reverse())
    expect(db.listed).toBe(Math.max(1, Math.ceil(count / 7)))
  })
  it('an error when the rest cannot be read', async () => {
    db.max = 7; db.failing = 2
    setLedger(10)
    await expect(getPendingSettlements()).rejects.toThrow('無法載入待確認的還款')
  })
})
