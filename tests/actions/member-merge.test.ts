import { beforeEach, describe, expect, it, vi } from 'vitest'

const rpc = vi.fn()
const eq = vi.fn()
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
    from: () => ({ select: () => ({ eq }) }),
  }),
}))

import { mergeOfflineMemberAction, previewMemberMergeAction, setTripManagerAction, unbindMemberAction } from '@/lib/actions/members'

const member = (id: string, name: string, offline: string | null = null) =>
  ({ user_id: id, profiles: { display_name: name, offline_trip_id: offline } })
const merge = () => finished(mergeOfflineMemberAction('t1', 'dad', 'wang', 'v1', { e1: 'add' }))

beforeEach(() => {
  vi.resetAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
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

describe('previewMemberMergeAction', () => {
  it('sends the picked choices and returns the preview untouched', async () => {
    const preview = { version: 'v', nets: [] }
    rpc.mockResolvedValue({ data: preview, error: null })
    expect(await previewMemberMergeAction('t1', 'dad', 'wang', { e1: 'add' })).toEqual({ preview })
    expect(rpc).toHaveBeenCalledWith('preview_member_merge', { p_trip_id: 't1', p_offline_id: 'dad', p_user_id: 'wang', p_choices: { e1: 'add' } })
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
