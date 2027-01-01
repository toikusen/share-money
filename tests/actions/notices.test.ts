// What people are told after a write, from the action down to the push service.
// Only the edges are stand-ins: the database, and a push service that records.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApprovalStatus, Currency } from '@/types/database'

type Sent = { to: string; title: string; body: string; url: string; ttl: number }
const world = vi.hoisted(() => ({
  jobs: [] as Promise<unknown>[],
  members: { data: null as unknown, error: null as unknown },
  rpc: vi.fn(),
  push: vi.fn(),
  after: vi.fn(),
  hides: vi.fn(),
  /** Who paid the repayment that is answered */
  answered: 'mei',
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('next/server', () => ({ after: world.after }))
vi.mock('@/lib/site-url', () => ({ getRequestSiteUrl: vi.fn() }))
vi.mock('@block65/webcrypto-web-push', () => ({ buildPushPayload: async (message: unknown) => ({ method: 'POST', body: JSON.stringify(message) }) }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: (name: string, args: unknown) => ({ abortSignal: async () => world.hides(name, args) }),
    from: () => ({
      select: () => ({ in: (_: string, ids: string[]) => ({ order: async () => ({ data: ids.map(id => ({ id, user_id: id, endpoint: `https://push.test/${id}`, p256dh: 'p', auth: 'a' })), error: null }) }) }),
      delete: () => ({ in: async () => ({}) }),
    }),
  }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: world.rpc,
    auth: { getUser: async () => ({ data: { user: { id: 'hua' } } }) },
    from: (table: string) => ({
      select: () => table === 'trip_members'
        ? { eq: async () => world.members }
        : { eq: () => ({ single: async () => ({ data: { display_name: '小華', amount: 500, currency: 'TWD', trip_id: 't1', created_by: 'mei', paid_by: world.answered } }) }), in: () => ({ not: async () => ({ data: [{ id: 'mom' }] }) }) },
    }),
  }),
}))

import { confirmSettlementAction, createSettlementAction, deleteExpenseAction, rejectSettlementAction, updateExpenseAction } from '@/lib/actions/expenses'

const NAMES = { hua: '小華', mei: '小美', ming: '小明', lin: '阿林', mom: '媽媽', gone: '已刪除使用者' }
const member = (id: keyof typeof NAMES) => ({ user_id: id, profiles: { display_name: NAMES[id], offline_trip_id: id === 'mom' ? 't1' : null, deleted_at: id === 'gone' ? '2026-01-01' : null } })

let seq = 0
type Shares = Record<string, number>
function record(paidBy: string, shares: Shares, more: { kind?: 'expense' | 'settlement'; title?: string; currency?: Currency; status?: ApprovalStatus; by?: string; amount?: number } = {}) {
  const id = `r${++seq}`
  return {
    id, trip_id: 't1', created_by: more.by ?? 'hua', kind: more.kind ?? 'expense', title: more.title ?? '拉麵',
    amount: more.amount ?? Object.values(shares).reduce((a, b) => a + b, 0), currency: more.currency ?? 'TWD', paid_by: paidBy,
    paid_at: '2026-01-01T00:00:00+00:00', created_at: `2026-01-01T00:00:${String(seq % 60).padStart(2, '0')}+00:00`,
    expense_splits: Object.entries(shares).map(([user_id, amount]) => ({ expense_id: id, user_id, amount, approval_status: more.status ?? 'approved' })),
  }
}
const repaid = (from: string, to: string, amount: number, status: ApprovalStatus = 'approved') => record(from, { [to]: amount }, { kind: 'settlement', title: '還款', by: from, status })
const ledger = (...records: unknown[]) => ({ name: '東京', foreign_currency: null, exchange_rate: null, records })

const answers = (data: unknown) => world.rpc.mockResolvedValue({ data, error: null })
const sent = (): Sent[] => world.push.mock.calls.map(([url, req]) => {
  const { data, options } = JSON.parse(req.body)
  return { to: String(url).split('/').at(-1)!, ...data, ttl: options.ttl }
})
const told = () => Object.fromEntries(sent().map(s => [s.to, s.body]))
const settle = async () => { await Promise.all(world.jobs) }

const form = { requestId: 'q', version: 1, earlier: [], expenseId: 'e1', tripId: 'other-trip', title: '拉麵', amount: 10, currency: 'TWD' as const, paidBy: 'hua', paidAt: '2026-01-01T00:00:00Z', splits: [{ user_id: 'hua', amount: 10 }] }
async function change(before: unknown, after: unknown) {
  answers({ status: 'saved', actor: 'hua', before, after })
  expect(await updateExpenseAction(form)).toEqual({ success: true })
  await settle()
}
async function remove(before: unknown, actor = 'hua') {
  answers(before ? { status: 'deleted', actor, before } : { status: 'gone' })
  expect(await deleteExpenseAction('e1', 'other-trip', 1)).toEqual({ success: true })
  await settle()
}
/** hua confirms what `by` recorded */
async function confirm(book: unknown, by = 'mei') {
  answers({ status: 'approved', changed: true, actor: 'hua', record: repaid(by, 'hua', 500), ledger: book })
  expect(await confirmSettlementAction('s1', 'other-trip')).toEqual({ success: true })
  await settle()
}

beforeEach(() => {
  world.jobs = []
  world.answered = 'mei'
  world.rpc.mockReset()
  world.hides.mockReset().mockResolvedValue({ data: [], error: null })
  world.after.mockReset().mockImplementation(job => { world.jobs.push(job) })
  world.push.mockReset().mockImplementation(async () => new Response(null, { status: 201 }))
  world.members = { data: (Object.keys(NAMES) as (keyof typeof NAMES)[]).map(member), error: null }
  vi.stubGlobal('fetch', world.push)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('a changed expense', () => {
  it('tells who shared it before or shares it now, and who paid: once each, from what to what', async () => {
    await change(record('mei', { hua: 100, mei: 200, ming: 200 }), record('mei', { hua: 100, mei: 250, lin: 250 }))
    expect(told()).toEqual({
      mei: '小華 改了「拉麵」：總額從 NT$500 改成 NT$600，你的分攤從 NT$200 改成 NT$250',
      ming: '小華 改了「拉麵」：總額從 NT$500 改成 NT$600，你不用再分攤這筆（原本 NT$200）',
      lin: '小華 改了「拉麵」：總額從 NT$500 改成 NT$600，你被加進這筆，要分攤 NT$250',
    })
    expect(sent()).toHaveLength(3)
    expect(sent()[0]).toMatchObject({ title: '費用有更動', url: '/trips/t1', ttl: 3 * 24 * 60 * 60 })
  })
  it('skips 臨時成員, deleted accounts and people who are not in the ledger', async () => {
    await change(record('mom', { gone: 100, stranger: 100, mei: 100 }), record('mom', { gone: 150, stranger: 150, mei: 150 }))
    expect(Object.keys(told())).toEqual(['mei'])
  })
  it('names both payers, and calls the reader 你', async () => {
    await change(record('mei', { hua: 100 }), record('ming', { hua: 100 }))
    expect(told()).toEqual({ mei: '小華 改了「拉麵」：付款人從 你 改成 小明', ming: '小華 改了「拉麵」：付款人從 小美 改成 你' })
  })
  it('counts another currency with the same number', async () => {
    await change(record('hua', { mei: 100 }), record('hua', { mei: 100 }, { currency: 'JPY' }))
    expect(told().mei).toBe('小華 改了「拉麵」：總額從 NT$100 改成 ¥100，你的分攤從 NT$100 改成 ¥100')
  })
  it('says so when only the others share differently', async () => {
    await change(record('hua', { mei: 100, ming: 100, lin: 100 }), record('hua', { mei: 100, ming: 50, lin: 150 }))
    expect(told().mei).toBe('小華 改了「拉麵」：其他人的分攤有調整')
  })
  it('gives the old name first when that changed as well', async () => {
    await change(record('hua', { mei: 100 }), record('hua', { mei: 120 }, { title: '晚餐' }))
    expect(told().mei).toContain('小華 改了「拉麵」（現在叫「晚餐」）：總額從')
  })
  it('stays silent when only the name differs, or nothing (sent again)', async () => {
    const before = record('mei', { hua: 100, mei: 200 })
    await change(before, { ...before, title: '晚餐', paid_at: '2026-02-02T00:00:00+00:00', expense_splits: [...before.expense_splits].reverse() })
    await change(before, before)
    expect(world.rpc).toHaveBeenCalledWith('save_expense', expect.objectContaining({ p_expense_id: 'e1', p_request_id: 'q', p_version: 1, p_earlier: [] }))
    expect(sent()).toEqual([])
  })
})

describe('a deleted record', () => {
  it('tells the payer and everybody who shared it', async () => {
    await remove(record('mei', { hua: 100, mei: 0, ming: 400 }))
    expect(told()).toEqual({
      mei: '小華 刪除了「拉麵」NT$500，已不計入結算',
      ming: '小華 刪除了「拉麵」NT$500，已不計入結算。你原本分攤 NT$400',
    })
    expect(sent()[0]).toMatchObject({ title: '費用已刪除', url: '/trips/t1' })
  })
  it('calls a repayment a repayment, and tells the other side', async () => {
    await remove(repaid('hua', 'mei', 500, 'pending'))
    expect(sent()).toEqual([expect.objectContaining({ to: 'mei', title: '還款紀錄已刪除', body: '小華 刪除了 小華 還給 你 的還款 NT$500，不用再確認' })])
    expect(told().mei).not.toContain('費用')
  })
  it('tells both sides when the one deleting is neither, and no 臨時成員', async () => {
    await remove(repaid('ming', 'mei', 500))
    expect(told()).toEqual({ ming: '小華 刪除了 你 還給 小美 的還款 NT$500，已不計入結算', mei: '小華 刪除了 小明 還給 你 的還款 NT$500，已不計入結算' })
    world.push.mockClear()
    await remove(repaid('mom', 'hua', 500))
    expect(sent()).toEqual([])
  })
  it('stays silent when it did not count, or was gone already', async () => {
    await remove(repaid('hua', 'mei', 500, 'rejected'))
    await remove(record('mei', { hua: 1, mei: 1 }, { status: 'rejected' }))
    await remove(null)
    expect(world.rpc).toHaveBeenCalledWith('drop_expense', { p_expense_id: 'e1', p_version: 1 })
    expect(sent()).toEqual([])
  })
})

describe('settled', () => {
  const book = () => ledger(record('hua', { mei: 500 }), repaid('mei', 'hua', 500))
  it('tells every other account once; who recorded the repayment also reads that it was confirmed', async () => {
    await confirm(book())
    expect(told()).toEqual({
      mei: '對方確認收到還款 NT$500，「東京」沒有未付或待確認的款項了',
      ming: '「東京」沒有未付或待確認的款項了',
      lin: '「東京」沒有未付或待確認的款項了',
    })
    expect(sent()).toHaveLength(3)
    expect(new Set(sent().map(s => s.title))).toEqual(new Set(['全部結清']))
  })
  it('does not say that nothing waits while a repayment to oneself does, unless nobody is left to answer it', async () => {
    const own = (id: string, by: string) => ({ ...repaid(id, id, 300, 'pending'), created_by: by })
    const mingReads = async (row: unknown) => {
      world.push.mockClear()
      await confirm(ledger(record('hua', { mei: 500 }), repaid('mei', 'hua', 500), row))
      return told().ming
    }
    expect(await mingReads(own('lin', 'lin'))).toBe('「東京」沒有未付的款項了')
    expect(await mingReads(own('gone', 'lin'))).toBe('「東京」沒有未付的款項了')
    expect(await mingReads(own('gone', 'gone'))).toBe('「東京」沒有未付或待確認的款項了')
  })
  const plain = [expect.objectContaining({ to: 'mei', title: '還款已確認', body: '對方確認收到還款 NT$500,已計入結算', url: '/trips/t1', ttl: 259_200 })]
  it('is only a confirmation while somebody still owes', async () => {
    await confirm(ledger(record('hua', { mei: 500, ming: 1 }), repaid('mei', 'hua', 500)))
    expect(sent()).toEqual(plain)
  })
  it('is only a confirmation while a repayment waits, even with every balance at 0', async () => {
    await confirm(ledger(record('hua', { mei: 500 }), repaid('mei', 'hua', 500), repaid('ming', 'lin', 5, 'pending')))
    expect(sent()).toEqual(plain)
  })
  it('falls back to the confirmation when it cannot tell', async () => {
    await confirm(ledger(record('hua', { mei: 500 }, { amount: NaN }), repaid('mei', 'hua', 500)))
    expect(sent()).toEqual(plain)
    world.push.mockClear()
    world.members = { data: null, error: { message: 'down' } }
    await confirm(book())
    expect(sent()).toEqual(plain)
  })
  it('falls back to the confirmation when who confirmed was removed before the member list was read', async () => {
    // Row level security then answers with an empty list, not with an error
    for (const left of [[], [member('mei'), member('ming')]]) {
      world.push.mockClear()
      world.members = { data: left, error: null }
      await confirm(book())
      expect(sent()).toEqual(plain)
    }
  })
  it('answering a repayment to myself tells nobody: it moved no money, and the ledger was settled before', async () => {
    // Recorded by mei: undoing a binding hands the records over to the creator
    const own = { ...repaid('hua', 'hua', 500), created_by: 'mei' }
    answers({ status: 'approved', changed: true, actor: 'hua', record: own, ledger: ledger(record('hua', { mei: 500 }), repaid('mei', 'hua', 500), own) })
    expect(await confirmSettlementAction('s1', 't1')).toEqual({ success: true })
    world.answered = 'hua'
    answers({ status: 'rejected', changed: true })
    expect(await rejectSettlementAction('s1', 't1')).toEqual({ success: true })
    await settle()
    expect(world.after).toHaveBeenCalledTimes(2)
    expect(sent()).toEqual([])
  })
  it('is not told again when the confirmation changed nothing', async () => {
    answers({ status: 'approved', changed: false })
    expect(await confirmSettlementAction('s1', 't1')).toEqual({ success: true })
    await settle()
    expect(world.rpc).toHaveBeenCalledWith('answer_settlement', { p_expense_id: 's1', p_accept: true })
    expect(sent()).toEqual([])
  })

  const repay = { requestId: 'q', userId: 'hua', tripId: 't1', toUser: 'mom', amount: 500, currency: 'TWD' as const, paidAt: '2026-01-01T00:00:00Z' }
  it('is checked at once for a repayment to a 臨時成員', async () => {
    answers({ status: 'created', actor: 'hua', record: repaid('hua', 'mom', 500), ledger: ledger(record('mom', { hua: 500 }), repaid('hua', 'mom', 500)) })
    expect(await createSettlementAction(repay)).toEqual({ success: true })
    await settle()
    expect(told()).toEqual({ mei: '「東京」沒有未付或待確認的款項了', ming: '「東京」沒有未付或待確認的款項了', lin: '「東京」沒有未付或待確認的款項了' })
  })
  it('is not told again for the same repayment, and nobody is while it is open', async () => {
    answers({ status: 'already_done', actor: 'hua' })
    expect(await createSettlementAction(repay)).toEqual({ success: true })
    answers({ status: 'created', actor: 'hua', record: repaid('hua', 'mom', 500), ledger: ledger(record('mom', { hua: 600 }), repaid('hua', 'mom', 500)) })
    expect(await createSettlementAction(repay)).toEqual({ success: true })
    await settle()
    expect(sent()).toEqual([])
  })
  it('still asks an account to confirm, as before', async () => {
    answers({ status: 'created', actor: 'hua' })
    expect(await createSettlementAction({ ...repay, toUser: 'mei' })).toEqual({ success: true })
    await settle()
    expect(sent()).toEqual([expect.objectContaining({ to: 'mei', title: '有還款等你確認', body: '小華 記錄了還款 NT$500,請確認', url: '/review', ttl: 259_200 })])
  })
})

it('still tells who recorded a repayment that it was refused', async () => {
  answers({ status: 'rejected', changed: true })
  expect(await rejectSettlementAction('s1', 't1')).toEqual({ success: true })
  await settle()
  expect(sent()).toEqual([expect.objectContaining({ to: 'mei', title: '還款被拒絕' })])
})

describe('who hides anything', () => {
  const before = record('mei', { hua: 100, mei: 200, ming: 200 })
  const after = record('mei', { hua: 100, mei: 250, ming: 250 })
  const inFull = '小華 改了「拉麵」：總額從 NT$500 改成 NT$600，你的分攤從 NT$200 改成 NT$250'
  const fixed = '和你有關的一筆費用改過了，打開看看改了什麼。'
  it('gets the fixed text; the others read every word as before', async () => {
    world.hides.mockResolvedValue({ data: ['mei'], error: null })
    await change(before, after)
    expect(world.hides).toHaveBeenCalledExactlyOnceWith('who_hides', { p_user_ids: ['mei', 'ming'] })
    expect(sent().map(({ to, title, body, url }) => [to, title, body, url]).sort()).toEqual([
      ['mei', '費用有更動', fixed, '/trips/t1'], ['ming', '費用有更動', inFull, '/trips/t1'],
    ])
  })
  it.each<[string, () => unknown]>([
    ['an error', () => ({ data: null, error: { code: 'PGRST202' } })],
    ['no list', () => ({ data: null, error: null })],
    ['a list of something else', () => ({ data: [{ who_hides: 'mei' }], error: null })],
    ['no answer', () => { throw new TypeError('fetch failed') }],
  ])('cannot be told, %s: everybody gets the fixed text', async (_, answer) => {
    world.hides.mockImplementation(async () => answer())
    await change(before, after)
    expect(told()).toEqual({ mei: fixed, ming: fixed })
  })
})

describe('saving does not depend on telling', () => {
  const before = record('mei', { hua: 100, mei: 200, ming: 200 })
  const after = record('mei', { hua: 100, mei: 250, ming: 250 })
  it('answers while the push service is still silent', async () => {
    world.push.mockImplementation(() => new Promise(() => {}))
    answers({ status: 'saved', actor: 'hua', before, after })
    expect(await updateExpenseAction(form)).toEqual({ success: true })
    await vi.waitFor(() => expect(world.push).toHaveBeenCalledTimes(2))
  })
  it('is saved when the push service, the member list or the scheduling fails', async () => {
    world.push.mockRejectedValue(new Error('push down'))
    await change(before, after)
    world.members = { data: null, error: { message: 'down' } }
    await change(before, after)
    await remove(before)
    world.after.mockImplementation(() => { throw new Error('outside a request scope') })
    await change(before, after)
    await confirm(ledger())
  })
  it('tells the others when one device fails', async () => {
    world.push.mockImplementation(async url => { if (String(url).endsWith('mei')) throw new Error('gone'); return new Response(null, { status: 201 }) })
    await change(before, after)
    expect(Object.keys(told()).sort()).toEqual(['mei', 'ming'])
  })
  it('tells nobody when the write was refused or its outcome is unknown', async () => {
    for (const error of [{ code: 'P0001', message: 'NOT_OWNER' }, { code: '', message: 'fetch failed' }]) {
      world.rpc.mockResolvedValue({ data: null, error })
      expect(await updateExpenseAction(form)).toHaveProperty('error')
      expect(await deleteExpenseAction('e1', 't1', 1)).toHaveProperty('error')
      expect(await confirmSettlementAction('s1', 't1')).toHaveProperty('error')
    }
    await settle()
    expect(sent()).toEqual([])
  })
})
