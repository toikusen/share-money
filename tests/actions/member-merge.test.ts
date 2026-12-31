import { beforeEach, describe, expect, it, vi } from 'vitest'

const rpc = vi.fn()
const eq = vi.fn()
/** The ledger as the database has it, and what one asks it for */
const db = { trip: null as { exchange_rate: number | null } | null, members: [] as unknown[], expenses: [] as unknown[], fails: false, reads: 0 }
const push = vi.fn()
const revalidate = vi.fn()

const jobs: Promise<unknown>[] = []
/** What the action left running in the background is over, too. */
const finished = async <T>(action: Promise<T>): Promise<T> => { try { return await action } finally { await Promise.all(jobs) } }

vi.mock('next/server', () => ({ after: (job: Promise<unknown>) => { jobs.push(job) } }))
vi.mock('next/cache', () => ({ revalidatePath: (path: string) => revalidate(path) }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/site-url', () => ({ getRequestSiteUrl: vi.fn() }))
vi.mock('@/lib/push', () => ({ sendPushToUsers: (...args: unknown[]) => push(...args) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'owner' } } }) },
    rpc,
    from: (table: string) => table !== 'trips' ? { select: () => ({ eq }) } : {
      select: (columns: string) => {
        db.reads++
        if (db.fails) return { eq: () => ({ order: () => { throw new Error('db down') }, maybeSingle: async () => ({ data: null, error: { message: 'db down' } }) }) }
        return columns.includes('expenses_count') ? ledgerQuery(db).select(columns) : { eq: () => ({ maybeSingle: async () => ({ data: db.trip, error: null }) }) }
      },
    },
  }),
}))

import { ledgerQuery } from '../fake-ledger.mjs'
import { mergeOfflineMemberAction, previewMemberMergeAction, setTripManagerAction, unbindMemberAction } from '@/lib/actions/members'

const member = (id: string, name: string, offline: string | null = null) =>
  ({ user_id: id, profiles: { display_name: name, offline_trip_id: offline } })
const merge = () => finished(mergeOfflineMemberAction('t1', 'dad', 'wang', 'v1', { e1: 'add' }))

beforeEach(() => {
  vi.resetAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  Object.assign(db, { trip: { exchange_rate: null }, members: [], expenses: [], fails: false, reads: 0 })
  rpc.mockResolvedValue({ data: { offline_name: '爸爸', already_done: false }, error: null })
  eq.mockResolvedValue({ data: [member('owner', '小華'), member('wang', '王大明'), member('mei', '小美'), member('mom', '媽媽', 't1')] })
})

describe('mergeOfflineMemberAction', () => {
  it('passes version and choices through, tells every account but the creator, refreshes the ledger', async () => {
    expect(await merge()).toEqual({ offlineName: '爸爸' })
    expect(rpc).toHaveBeenCalledWith('merge_offline_member', { p_trip_id: 't1', p_offline_id: 'dad', p_user_id: 'wang', p_version: 'v1', p_choices: { e1: 'add' } })
    expect(push).toHaveBeenCalledTimes(1)
    expect(push.mock.calls[0][0]).toEqual(['wang', 'mei'])
    expect(push.mock.calls[0][1].body).toContain('「爸爸」和 王大明 是同一個人')
    expect(revalidate.mock.calls.flat()).toEqual(['/trips/t1', '/trips/t1/balance'])
  })
  it('counts a repeated request as done, without telling everyone again', async () => {
    rpc.mockResolvedValue({ data: { offline_name: '爸爸', already_done: true }, error: null })
    expect(await merge()).toEqual({ offlineName: '爸爸' })
    expect(push).not.toHaveBeenCalled()
  })
  it('is done even when notifying fails', async () => {
    push.mockRejectedValue(new Error('push down'))
    expect(await merge()).toEqual({ offlineName: '爸爸' })
    eq.mockRejectedValue(new Error('db down'))
    expect(await merge()).toEqual({ offlineName: '爸爸' })
  })
  it('is not done on an error or an empty answer', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'PREVIEW_OUTDATED' } })
    expect(await merge()).toMatchObject({ code: 'PREVIEW_OUTDATED' })
    rpc.mockResolvedValue({ data: null, error: null })
    expect(await merge()).toMatchObject({ code: 'UNKNOWN' })
    expect(push).not.toHaveBeenCalled()
    expect(revalidate).not.toHaveBeenCalled()
  })
})

describe('mergeOfflineMemberAction and the rate of the preview', () => {
  const mergeAt = (rate?: number | null) => finished(mergeOfflineMemberAction('t1', 'dad', 'wang', 'v1', {}, rate))
  it.each([[0.2, 0.21], [null, 0.2], [0.2, null]])('seen with %s, now %s: look again, nothing is merged', async (seen, now) => {
    db.trip = { exchange_rate: now }
    expect(await mergeAt(seen)).toMatchObject({ code: 'PREVIEW_OUTDATED' })
    expect(rpc).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
  })
  it.each([0.2, null])('merges when it is still %s', async rate => {
    db.trip = { exchange_rate: rate }
    expect(await mergeAt(rate)).toEqual({ offlineName: '爸爸' })
  })
  const yen = (status = 'approved', kind = 'expense') =>
    ({ id: 'y', kind, currency: 'JPY', amount: 1000, paid_by: 'wang', expense_splits: [{ expense_id: 'y', user_id: 'mei', amount: 1000, approval_status: status }] })
  it.each([0.2, null])('a page from before the rate was sent, now %s: merges as it did without foreign money', async rate => {
    Object.assign(db, { trip: { exchange_rate: rate }, expenses: [{ ...yen(), id: 'twd', currency: 'TWD' }, yen('rejected')] })
    expect(await mergeAt()).toEqual({ offlineName: '爸爸' })
  })
  it.each([[0.2, yen()], [null, yen()], [0.2, yen('pending', 'settlement')]])('such a page, now %s: has to be loaded again when there is foreign money', async (rate, record) => {
    Object.assign(db, { trip: { exchange_rate: rate }, expenses: [record] })
    expect(await mergeAt()).toMatchObject({ code: 'OLD_PAGE', error: '網站剛剛更新，這次沒有存。請重新整理後再試一次。' })
    expect(rpc).not.toHaveBeenCalled()
  })
  describe.each([null, 0, NaN, 'NaN', ''] as (number | null)[])('there is no rate: %j', rate => {
    it.each([yen(), yen('approved', 'settlement'), yen('pending', 'settlement')])('merges nothing with foreign money', async record => {
      Object.assign(db, { trip: { exchange_rate: rate }, expenses: [record] })
      expect(await mergeAt(rate)).toMatchObject({ code: 'RATE_MISSING', error: expect.stringContaining('更新匯率') })
      expect(rpc).not.toHaveBeenCalled()
      expect(push).not.toHaveBeenCalled()
    })
    it('merges when the only foreign money was refused', async () => {
      Object.assign(db, { trip: { exchange_rate: rate }, expenses: [yen('rejected', 'settlement')] })
      expect(await mergeAt(rate)).toEqual({ offlineName: '爸爸' })
    })
  })
  it.each([undefined, null])('merges nothing when the ledger cannot be read, seen with %s', async seen => {
    db.fails = true
    expect(await mergeAt(seen)).toMatchObject({ code: 'UNKNOWN', error: expect.stringContaining('不確定') })
    expect(rpc).not.toHaveBeenCalled()
  })
  it('merges nothing when the rate cannot be read, without claiming that nothing happened', async () => {
    db.fails = true
    expect(await mergeAt(0.2)).toMatchObject({ code: 'UNKNOWN', error: expect.stringContaining('不確定') })
    expect(rpc).not.toHaveBeenCalled()
  })
  it('somebody who is no longer in the ledger is told so', async () => {
    db.trip = null
    rpc.mockResolvedValue({ data: null, error: { message: 'NOT_MEMBER' } })
    expect(await mergeAt(0.2)).toMatchObject({ code: 'NOT_MEMBER' })
  })
})

describe('previewMemberMergeAction', () => {
  const people = ['me', 'dad', 'wang', 'mei']
  const share = (user_id: string, amount: number) => ({ expense_id: 'e1', user_id, amount, approval_status: 'approved' })
  const dinner = (...amounts: number[]) => ({
    id: 'e1', kind: 'expense', title: '晚餐', amount: amounts.reduce((a, b) => a + b, 0), currency: 'TWD', paid_by: 'mei', paid_at: '2026-07-01T04:00:00Z', created_at: '2026-07-01T04:00:00Z',
    expense_splits: amounts.map((n, i) => share(people[i], n)),
  })
  const reply = (version: string, choice = 'resplit') => ({
    data: {
      version, choices: { e1: choice }, settlements: [], expense_count: 1,
      expenses: [{ expense_id: 'e1', shares: [{ user_id: 'me', before: 100, resplit: 150, add: 100 }, { user_id: 'dad', before: 100, resplit: 0, add: 0 }, { user_id: 'wang', before: 100, resplit: 150, add: 200 }] }],
    },
    error: null,
  })
  const show = () => previewMemberMergeAction('t1', 'dad', 'wang', { e1: 'add' })
  beforeEach(() => {
    Object.assign(db, { trip: { id: 't1', exchange_rate: 0.2 }, members: people.map(user_id => ({ user_id })), expenses: [dinner(100, 100, 100)] })
  })
  const asked = async () => {
    const shown = await show()
    if (!('preview' in shown)) throw new Error(shown.code)
    return Object.fromEntries(shown.preview.amounts.people.map(p => [p.userId, [p.before.asked, p.after.asked]]))
  }

  it('sends the picked choices; adds what everybody is asked for to what the database says', async () => {
    rpc.mockResolvedValue(reply('v', 'add'))
    const shown = await show()
    expect(shown).toMatchObject({ preview: { ...reply('v', 'add').data, exchangeRate: 0.2 } })
    expect(await asked()).toEqual({ wang: [-100, -200], me: [-100, -100], mei: [300, 300] })
    expect(rpc).toHaveBeenCalledWith('preview_member_merge', { p_trip_id: 't1', p_offline_id: 'dad', p_user_id: 'wang', p_choices: { e1: 'add' } })
    rpc.mockResolvedValue(reply('v'))
    expect(await asked()).toEqual({ wang: [-100, -150], me: [-100, -150], mei: [300, 300] })
  })
  it('starts over when the ledger changed while it was read', async () => {
    rpc.mockResolvedValueOnce(reply('v1')).mockResolvedValueOnce(reply('v2')).mockResolvedValueOnce(reply('v2'))
    expect(await show()).toMatchObject({ preview: { version: 'v2' } })
    expect([rpc.mock.calls.length, db.reads]).toEqual([3, 2])
  })
  it('shows no amounts while it keeps changing', async () => {
    let n = 0
    rpc.mockImplementation(async () => reply(`v${n++}`))
    expect(await show()).toMatchObject({ code: 'TRY_AGAIN' })
    expect(n).toBeLessThan(6)
  })
  it('passes on a refusal, also one that comes while reading', async () => {
    const refused = { data: null, error: { message: 'INVALID_CHOICES' } }
    rpc.mockResolvedValue(refused)
    expect(await show()).toMatchObject({ code: 'INVALID_CHOICES' })
    expect(db.reads).toBe(0)
    rpc.mockReset().mockResolvedValueOnce(reply('v')).mockResolvedValue(refused)
    expect(await show()).toMatchObject({ code: 'INVALID_CHOICES' })
  })
  it('shows no amounts when the ledger cannot be read, is gone, or has a share without an amount', async () => {
    rpc.mockResolvedValue(reply('v'))
    db.expenses = [{ ...dinner(100, 100, 100, 100) }]
    expect(await show()).toMatchObject({ code: 'UNKNOWN', error: expect.stringContaining('算不出') })
    db.trip = null
    expect(await show()).toMatchObject({ code: 'NOT_MEMBER' })
    db.fails = true
    expect(await show()).toMatchObject({ code: 'UNKNOWN', error: expect.stringContaining('算不出') })
  })
})

describe('unbindMemberAction', () => {
  it('returns what the undo did and tells the others', async () => {
    const result = { merged: true, restored: 2, changed: [{ expense_id: 'e', title: '晚餐' }], deleted: 1 }
    rpc.mockResolvedValue({ data: result, error: null })
    expect(await finished(unbindMemberAction('t1', 'wang'))).toEqual({ result })
    expect(push.mock.calls[0][0]).toEqual(['wang', 'mei'])
    expect(push.mock.calls[0][1].title).toBe('成員合併已復原')
  })
  it('stays silent for a member bound on joining, as before', async () => {
    rpc.mockResolvedValue({ data: { merged: false }, error: null })
    expect(await finished(unbindMemberAction('t1', 'wang'))).toEqual({ result: { merged: false } })
    expect(push).not.toHaveBeenCalled()
  })
  it('says whom to undo first', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'UNDO_LATER_MERGE_FIRST:媽媽' } })
    expect(await finished(unbindMemberAction('t1', 'wang'))).toMatchObject({ error: expect.stringContaining('「媽媽」') })
  })
})

describe('setTripManagerAction', () => {
  const stamp = { requestId: 'q1', versions: { manager: 1 }, earlier: [] }
  it('asks the database and refreshes the trip', async () => {
    rpc.mockResolvedValue({ data: { status: 'saved', versions: { manager: 2 } }, error: null })
    expect(await setTripManagerAction(stamp, 't1', 'wang', true)).toEqual({ success: true, versions: { manager: 2 } })
    expect(rpc).toHaveBeenCalledWith('save_trip_manager', { p_request_id: 'q1', p_versions: { manager: 1 }, p_earlier: [], p_trip_id: 't1', p_user_id: 'wang', p_manager: true })
    expect(revalidate).toHaveBeenCalledWith('/trips/t1')
  })
  it('says who may, and never reports success for an error it does not know', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'NOT_OWNER', code: 'P0001' } })
    expect(await setTripManagerAction(stamp, 't1', 'wang', true)).toEqual({ error: '只有帳本建立者可以設定管理者。' })
    rpc.mockResolvedValue({ data: null, error: { message: 'function save_trip_manager does not exist', code: 'PGRST202' } })
    expect(await setTripManagerAction(stamp, 't1', 'wang', true)).toEqual({ error: '沒有設定成功，請再試一次。' })
    expect(revalidate).not.toHaveBeenCalled()
  })
})
