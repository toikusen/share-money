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

import { unbindMemberAction } from '@/lib/actions/members'
import { loadAppActivity, loadAppTrips } from '@/lib/app-ledger'
import { loadTripPhotos } from '@/lib/avatars'
import { readLedger } from '@/lib/ledger'
import { getPendingSettlements } from '@/lib/reviews'
import { createClient } from '@/lib/supabase/server'
vi.mock('next/cache', () => ({ revalidatePath: () => {} }))
vi.mock('@/lib/background', () => ({ inBackground: () => {} }))

const TRIP = '11111111-0000-4000-8000-000000000001'
const LIST = { blocked: [{ id: 'bad', since: '' }], members: ['bad'], expenses: [], trips: [], entries: [] }
const answers = (over: Record<string, unknown>) => rpc.mockImplementation(async (name: string) => over[name] ?? { data: null, error: null })
const trip = { id: TRIP, name: '壞帳本', created_by: 'bad' }
const expense = { id: 'e1', title: '壞標題', note: '壞備註', created_by: 'bad', paid_by: 'bad', payer: { display_name: '壞名字' }, expense_splits: [], split_count: [{ count: 0 }] }

const READS: [string, () => Promise<unknown>][] = [
  ['a ledger', async () => readLedger(await createClient(), TRIP, { trip: '', members: '', expenses: '' })],
  ['the photos', async () => loadTripPhotos(await createClient(), TRIP)],
  ['repayments to confirm', getPendingSettlements],
  ['the list of ledgers', loadAppTrips],
  ['the activity', () => loadAppActivity(TRIP)],
  ['undoing a merge', () => unbindMemberAction(TRIP, 'bad')],
]
beforeEach(() => {
  rpc.mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const ledger = { ...trip, members_count: [{ count: 1 }], members_0: [{ user_id: 'bad', profiles: { id: 'bad', display_name: '壞名字' } }], expenses_count: [{ count: 1 }], expenses_0: [expense] }
  rows.current = {
    trips: { data: ledger, error: null },
    trip_members: { data: [{ user_id: 'me', profiles: { display_name: '我' } }, { user_id: 'bad', profiles: { display_name: '壞名字' } }], count: 2, error: null },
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
  known_texts: { data: { titles: [], names: [] }, error: null },
}
const asked = (name: string) => { if (name === 'the list of ledgers') rows.current.trips = { data: [trip], count: 1, error: null } }

describe.each(READS)('%s', (name, read) => {
  it('has nothing of whom I blocked', async () => {
    asked(name); answers({ ...OTHERS, my_hidden: { data: LIST, error: null } })
    const text = JSON.stringify(await read())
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
it('the error about a later merge does not name it', async () => {
  answers({ my_hidden: { data: LIST, error: null }, unbind_member: { data: null, error: { code: 'P0001', message: 'UNDO_LATER_MERGE_FIRST:壞名字' } } })
  expect(await unbindMemberAction(TRIP, 'bad')).toMatchObject({ code: 'UNDO_LATER_MERGE_FIRST', error: expect.not.stringContaining('壞') })
})
