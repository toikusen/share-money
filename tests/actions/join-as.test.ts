import { beforeEach, describe, expect, it, vi } from 'vitest'

const rpc = vi.fn()
const eq = vi.fn()
const push = vi.fn()
const getUser = vi.fn()

const jobs: Promise<unknown>[] = []
/** What the action left running in the background is over, too. */
const finished = async <T>(action: Promise<T>): Promise<T> => { try { return await action } finally { await Promise.all(jobs) } }

vi.mock('next/server', () => ({ after: (job: Promise<unknown>) => { jobs.push(job) } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`REDIRECT ${to}`) } }))
vi.mock('@/lib/site-url', () => ({ getRequestSiteUrl: vi.fn() }))
vi.mock('@/lib/push', () => ({ sendPushToUsers: (...args: unknown[]) => push(...args) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: () => getUser() },
    rpc,
    from: () => ({ select: () => ({ eq }) }),
  }),
}))

import { claimOfflineMemberAction, joinTripAction, joinTripAsAction } from '@/lib/actions/members'

const member = (id: string, name: string, offline: string | null = null) =>
  ({ user_id: id, profiles: { display_name: name, offline_trip_id: offline } })

beforeEach(() => {
  vi.resetAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  getUser.mockResolvedValue({ data: { user: { id: 'me' } }, error: null })
  rpc.mockResolvedValue({ data: [{ trip_id: 't1', offline_name: '媽媽', already_done: false, merged: false }], error: null })
  eq.mockResolvedValue({ data: [member('owner', 'A'), member('b', 'B'), member('me', '小美'), member('dad', '爸爸', 't1')] })
})

describe('joinTripAsAction', () => {
  it('tells every other account in the trip, then opens it', async () => {
    await expect(finished(joinTripAsAction('tok', 'mom'))).rejects.toThrow('REDIRECT /trips/t1')
    expect(rpc).toHaveBeenCalledWith('join_trip_as', { p_invite_token: 'tok', p_offline_id: 'mom' })
    expect(push).toHaveBeenCalledTimes(1)
    const [to, payload] = push.mock.calls[0]
    expect(to).toEqual(['owner', 'b'])
    expect(payload.body).toContain('小美 接手了「媽媽」的帳')
  })
  it('joins even when notifying fails', async () => {
    push.mockRejectedValue(new Error('push down'))
    await expect(finished(joinTripAsAction('tok', 'mom'))).rejects.toThrow('REDIRECT /trips/t1')
    eq.mockRejectedValue(new Error('db down'))
    await expect(finished(joinTripAsAction('tok', 'mom'))).rejects.toThrow('REDIRECT /trips/t1')
  })
  it('does not notify again on a repeated submit', async () => {
    rpc.mockResolvedValue({ data: [{ trip_id: 't1', offline_name: '媽媽', already_done: true }], error: null })
    await expect(finished(joinTripAsAction('tok', 'mom'))).rejects.toThrow('REDIRECT /trips/t1')
    expect(push).not.toHaveBeenCalled()
  })
  it('goes back to the list with the reason when the pick is refused', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'MEMBER_UNAVAILABLE' } })
    await expect(finished(joinTripAsAction('tok', 'mom'))).rejects.toThrow(/^REDIRECT \/join\/tok\?error=MEMBER_UNAVAILABLE$/)
    rpc.mockResolvedValue({ data: null, error: { message: 'INVALID_TOKEN' } })
    await expect(finished(joinTripAsAction('tok', 'mom'))).rejects.toThrow('REDIRECT /join/invalid')
    rpc.mockResolvedValue({ data: null, error: { message: 'fetch failed' } })
    await expect(finished(joinTripAsAction('tok', 'mom'))).rejects.toThrow('error=JOIN_FAILED')
    rpc.mockResolvedValue({ data: [], error: null })
    await expect(finished(joinTripAsAction('tok', 'mom'))).rejects.toThrow('error=JOIN_FAILED')
    expect(push).not.toHaveBeenCalled()
  })
})

describe('nobody can tell who is signed in', () => {
  it('stays here instead of asking to sign in', async () => {
    getUser.mockResolvedValue({ data: { user: null }, error: { name: 'AuthRetryableFetchError', status: 0 } })
    expect(await joinTripAction('tok')).toEqual({ error: expect.stringContaining('現在連不上') })
    await expect(joinTripAsAction('tok', 'mom')).rejects.toThrow('REDIRECT /join/tok?error=JOIN_FAILED')
    await expect(claimOfflineMemberAction('tok')).rejects.toThrow('REDIRECT /claim/tok?error=NO_ANSWER')
  })
  it('asks to sign in without a session', async () => {
    getUser.mockResolvedValue({ data: { user: null }, error: { name: 'AuthSessionMissingError', status: 400 } })
    await expect(claimOfflineMemberAction('tok')).rejects.toThrow('REDIRECT /login')
  })
})

describe('claimOfflineMemberAction', () => {
  it('tells everyone too, not only the creator', async () => {
    await expect(finished(claimOfflineMemberAction('tok'))).rejects.toThrow('REDIRECT /trips/t1')
    expect(push.mock.calls[0][0]).toEqual(['owner', 'b'])
  })
})
