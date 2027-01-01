import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
vi.unmock('@/lib/hidden')
const { rpc, rows } = vi.hoisted(() => ({ rpc: vi.fn(), rows: { current: {} as Record<string, unknown> } }))
vi.mock('react', async original => ({ ...await original<typeof import('react')>(), cache: <F>(load: F) => load }))
vi.mock('@/lib/supabase/server', () => {
  const query = (table: string): unknown => new Proxy({}, {
    get: (_, key) => (key === 'then'
      ? (done: (answer: unknown) => void) => done(rows.current[table])
      : () => query(table)),
  })
  return { createClient: async () => ({ rpc, from: query }), getAuthUser: async () => ({ id: 'me' }) }
})

import ActivityPage from '@/app/(app)/trips/[id]/activity/page'
import TripPage from '@/app/(app)/trips/[id]/page'
import TripsPage from '@/app/(app)/trips/page'
import { updateExpenseAction } from '@/lib/actions/expenses'
import { previewMemberMergeAction, unbindMemberAction } from '@/lib/actions/members'
import { loadAppActivity, loadAppLedger, loadAppMembers, loadAppTrips } from '@/lib/app-ledger'
import { loadTripPhotos } from '@/lib/avatars'
import { readLedger } from '@/lib/ledger'
import { getPendingSettlements } from '@/lib/reviews'
import { createClient } from '@/lib/supabase/server'
vi.mock('next/cache', () => ({ revalidatePath: () => {} }))
vi.mock('next/navigation', () => ({ useRouter: () => ({}), notFound: () => { throw new Error('404') }, redirect: (to: string) => { throw new Error(to) } }))
vi.mock('@/lib/background', () => ({ inBackground: () => {} }))
vi.mock('@/lib/site-url', () => ({ getRequestSiteUrl: async () => 'https://example.com' }))
vi.mock('@/lib/actions/trips', () => ({ fetchForeignRates: async () => ({}) }))

const TRIP = '11111111-0000-4000-8000-000000000001'
const LIST = { blocked: [{ id: 'bad', since: '' }], members: ['bad'], expenses: [], trips: [], entries: [] }
const answers = (over: Record<string, unknown>) => rpc.mockImplementation(async (name: string) => over[name] ?? { data: null, error: null })
const trip = { id: TRIP, name: '壞帳本', created_by: 'bad' }
const expense = { id: 'e1', title: '壞標題', note: '壞備註', created_by: 'bad', paid_by: 'bad', kind: 'expense', amount: 0, currency: 'TWD', payer: { display_name: '壞名字' }, expense_splits: [], split_count: [{ count: 0 }] }

const page = { params: Promise.resolve({ id: TRIP }) }
const change = () => updateExpenseAction({
  requestId: 'q', version: 1, earlier: [], expenseId: 'mine', tripId: TRIP, title: '午餐', amount: 10, currency: 'TWD', paidBy: 'me', paidAt: '2026-01-01T00:00:00Z', splits: [{ user_id: 'me', amount: 10 }],
})

const READS: [string, () => Promise<unknown>][] = [
  ['a ledger', async () => readLedger(await createClient(), TRIP, { trip: '', members: '', expenses: '' })],
  ['the photos', async () => loadTripPhotos(await createClient(), TRIP)],
  ['repayments to confirm', getPendingSettlements],
  ['the list of ledgers', loadAppTrips],
  ['the activity', () => loadAppActivity(TRIP)],
  ['undoing a merge', () => unbindMemberAction(TRIP, 'bad')],
  ['the preview of a merge', () => previewMemberMergeAction(TRIP, 'guest', 'bad', {})],
  ['the members in the app', () => loadAppMembers(TRIP)],
  ['the page of a ledger', () => TripPage(page)],
  ['the page of the activity', () => ActivityPage(page)],
  ['the page with the list of ledgers', TripsPage],
]
beforeEach(() => {
  rpc.mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const ledger = { ...trip, invite_token: 'x', members_count: [{ count: 2 }], members_0: [{ user_id: 'bad', profiles: { id: 'bad', display_name: '壞名字' } }, { user_id: 'me', is_manager: true, profiles: { id: 'me', display_name: '我' } }], expenses_count: [{ count: 1 }], expenses_0: [{ ...expense }] }
  rows.current = {
    trips: { data: ledger, error: null },
    trip_members: { data: [{ user_id: 'me', profiles: { id: 'me', display_name: '我' } }, { user_id: 'bad', profiles: { id: 'bad', display_name: '壞名字' } }], count: 2, error: null },
    activity_logs: { data: [{ id: 'l1', action: 'expense.created', actor_id: 'bad', actor: { display_name: '壞名字' }, details: { title: '壞標題' } }], error: null },
    expense_splits: { data: [{ expense_id: 'e1', settlement: { id: 'e1', amount: 1, currency: 'TWD', paid_at: '', trip_id: TRIP, paid_by: 'bad', trip, payer: { display_name: '壞名字' } } }], count: 1, error: null },
    profiles: { data: [], error: null },
    expenses: { data: [{ id: 'e1', created_by: 'bad' }], error: null },
  }
})
const OTHERS = {
  get_trip_avatars: { data: [{ user_id: 'bad', google_url: 'https://壞照片', version: null }], error: null },
  get_pending_review_count: { data: 1, error: null },
  unbind_member: { data: { merged: true, restored: 1, deleted: 0, changed: [{ expense_id: 'e1', title: '壞標題' }] }, error: null },
  trip_member_bindings: { data: [{ user_id: 'bad', offline_name: '壞舊名', merged: true, can_undo: true }], error: null },
  preview_member_merge: { data: { version: 'v', choices: {}, expenses: [{ expense_id: 'e1', title: '壞標題', shares: [] }], settlements: [], expense_count: 1 }, error: null },
  known_texts: { data: { titles: [], offline: [], names: [] }, error: null },
}
const asked = (name: string) => { if (name.endsWith('the list of ledgers')) rows.current.trips = { data: [trip], count: 1, error: null } }

describe.each(READS)('%s', (name, read) => {
  it('has nothing of whom I blocked', async () => {
    asked(name); answers({ ...OTHERS, my_hidden: { data: LIST, error: null } })
    const answer = await read()
    expect(answer).not.toHaveProperty('error')
    // A page is asked for what it hands to its parts, without the parts themselves
    const text = JSON.stringify(answer, (key, value) => (key === 'type' ? undefined : key === 'nameOf' ? value('bad') : value))
    expect(text.length).toBeGreaterThan(1)
    expect(text).not.toContain('壞')
  })
  it('the list cannot be read, or is none: not as if nobody was blocked', async () => {
    for (const my_hidden of [{ data: null, error: { code: 'PGRST202', message: 'no such function' } }, { data: null, error: null }]) {
      asked(name); answers({ ...OTHERS, my_hidden })
      const answer = await read().catch(() => 'refused')
      expect(answer === 'refused' || 'error' in (answer as object)).toBe(true)
    }
    expect(rpc).not.toHaveBeenCalledWith('unbind_member', expect.anything())
  })
})

describe.each([['the list of ledgers', loadAppTrips], ['one ledger', () => loadAppLedger(TRIP)]])('the mark that comes with %s', (name, load) => {
  const NOBODY = { ...LIST, blocked: [], members: [] }
  const markOf = async (...lists: object[]) => {
    asked(name); answers(OTHERS)
    const others = rpc.getMockImplementation()!
    let times = 0
    rpc.mockImplementation(async (called: string) => (called === 'my_hidden' ? { data: lists[Math.min(times++, lists.length - 1)], error: null } : others(called)))
    // Reading a ledger takes things out of the rows it got.
    const before = structuredClone(rows.current)
    const answer = (await load())!
    rows.current = before
    expect(answer.hiddenMark).toMatch(/^[\w-]{43}$/)
    return { mark: answer.hiddenMark, text: JSON.stringify(answer) }
  }
  it('is that of the list the names were replaced with, although somebody is blocked right then', async () => {
    const [before, after, during] = [await markOf(NOBODY), await markOf(LIST), await markOf(NOBODY, LIST)]
    expect(before.mark).not.toBe(after.mark)
    expect(during.text).toContain('壞')
    expect(during.mark).toBe(before.mark)
    const undone = await markOf(LIST, NOBODY)
    expect(undone.text).not.toContain('壞')
    expect(undone.mark).toBe(after.mark)
  })
  it('changes with everything that hides, and not with the order or the dates', async () => {
    const two = { ...LIST, blocked: [{ id: 'bad', since: '1' }, { id: 'b', since: '2' }] }
    expect((await markOf(two)).mark).toBe((await markOf({ ...two, blocked: [{ id: 'b', since: '3' }, { id: 'bad', since: '1' }], reported: 4 })).mark)
    const marks = []
    for (const over of [{}, { blocked: [{ id: 'x', since: '' }] }, ...['members', 'expenses', 'trips', 'entries'].map(kind => ({ [kind]: ['x'] }))]) marks.push((await markOf({ ...NOBODY, ...over })).mark)
    expect(new Set(marks).size).toBe(6)
  })
})

describe('「綁定自」 of an offline member I reported, taken over by somebody I did not', () => {
  const MINE = { ...LIST, blocked: [], members: ['guest'] }
  const binding = { user_id: 'fine', offline_name: '壞舊名', merged: true, can_undo: true }
  const other = { user_id: 'me', offline_name: '好名', merged: true, can_undo: true }
  const owner = { trip_member_bindings: { data: [binding, other], error: null } }
  const both: [string, () => Promise<unknown>][] = [['the app', () => loadAppMembers(TRIP)], ['the website', () => TripPage(page)]]
  const textOf = async (read: () => Promise<unknown>) => JSON.stringify(await read(), (key, value) => (key === 'type' ? undefined : value))
  it.each(both)('%s', async (_, read) => {
    answers({ ...OTHERS, ...owner, my_hidden: { data: MINE, error: null }, known_texts: { data: { titles: [], offline: ['guest', 'fine'], names: ['壞舊名'] }, error: null } })
    const text = await textOf(read)
    expect(text).not.toContain('壞舊名')
    expect(text).toContain('好名')
    expect(rpc).toHaveBeenCalledWith('known_texts', { p_trip_id: TRIP, p_titles: [] })
  })
  it.each(both)('%s: the names cannot be read, so nothing is shown', async (_, read) => {
    for (const known_texts of [{ data: null, error: { message: 'down' } }, { data: { titles: [], names: [] }, error: null }]) {
      answers({ ...OTHERS, ...owner, my_hidden: { data: MINE, error: null }, known_texts })
      await expect(read()).rejects.toBeTruthy()
    }
  })
  it.each(both)('%s: who hides nothing gets them as they are, and is asked nothing more', async (_, read) => {
    answers({ ...OTHERS, ...owner, my_hidden: { data: { ...LIST, blocked: [], members: [] }, error: null } })
    expect(await textOf(read)).toContain(JSON.stringify([binding, other]))
    expect(rpc).not.toHaveBeenCalledWith('known_texts', expect.anything())
  })
})
it('the error about a later merge does not name it', async () => {
  answers({ my_hidden: { data: LIST, error: null }, unbind_member: { data: null, error: { code: 'P0001', message: 'UNDO_LATER_MERGE_FIRST:壞名字' } } })
  expect(await unbindMemberAction(TRIP, 'bad')).toMatchObject({ code: 'UNDO_LATER_MERGE_FIRST', error: expect.not.stringContaining('壞') })
})

describe('an expense of mine that was changed meanwhile', () => {
  const current = { id: 'mine', trip_id: TRIP, created_by: 'me', title: '晚餐', amount: 20, currency: 'TWD', paid_by: 'bad', paid_at: '2026-01-01T00:00:00Z', note: null, version: 2, expense_splits: [{ user_id: 'bad', amount: 20 }] }
  const conflict = { save_expense: { data: { status: 'conflict', current }, error: null } }
  it('says who pays and shares it, but not by the name of whom I blocked', async () => {
    answers({ ...conflict, my_hidden: { data: LIST, error: null } })
    expect(await change()).toMatchObject({ changed: true, error: expect.stringMatching(/^(?!.*壞).*付款人是已封鎖的成員 bad，分擔是已封鎖的成員 bad/) })
  })
  it('the list cannot be read: names nobody', async () => {
    answers({ ...conflict, my_hidden: { data: null, error: { message: 'down' } } })
    expect(await change()).toMatchObject({ changed: true, error: expect.not.stringMatching(/壞|付款人是/) })
  })
})
