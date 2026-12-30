import { beforeEach, describe, expect, it, vi } from 'vitest'

const { rpc, background, getUser, members } = vi.hoisted(() => ({ rpc: vi.fn(), background: vi.fn(), getUser: vi.fn(), members: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/background', () => ({ inBackground: background }))
vi.mock('@/lib/push', () => ({ sendNotices: vi.fn(), sendPushToUsers: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser }, rpc, from: (table: string) => ({ select: () => ({ eq: (_: string, id: string) => members(table, id) }) }) }) }))

import { confirmSettlementAction, deleteExpenseAction, rejectSettlementAction, updateExpenseAction } from '@/lib/actions/expenses'
import { createTripAction } from '@/lib/actions/trips'

const says = (data: unknown) => rpc.mockResolvedValue({ data, error: null })
const edit = {
  requestId: 'q2', version: 3, earlier: ['q1'], expenseId: 'e1', tripId: 't1', title: '拉麵', amount: 300, currency: 'TWD' as const,
  paidBy: 'me', paidAt: '2026-01-01T00:00:00.000Z', note: '', splits: [{ user_id: 'me', amount: 100 }, { user_id: 'mei', amount: 200 }],
}
/** The same as `edit`, the way the database writes it */
const now = {
  trip_id: 't1', created_by: 'me', title: '拉麵', amount: 300, currency: 'TWD', paid_by: 'me', paid_at: '2026-01-01T00:00:00+00:00', note: null, version: 8,
  expense_splits: [{ user_id: 'mei', amount: 200 }, { user_id: 'me', amount: 100 }],
}
/** Who the caller can read in the trip; null = no name comes with them */
const inTrip = (names: Record<string, string | null>) =>
  members.mockReset().mockResolvedValue({ data: Object.entries(names).map(([user_id, display_name]) => ({ user_id, profiles: display_name && { display_name } })), error: null })
const newTrip = (more: Record<string, string> = { request_id: 'q1', user_id: 'me' }) => {
  const form = new FormData()
  for (const [name, value] of Object.entries({ name: '東京', type: 'travel', date_mode: 'none', ...more })) form.set(name, value)
  return createTripAction(form)
}

beforeEach(() => {
  rpc.mockReset(); background.mockReset()
  inTrip({ me: '林小華', mei: '張小美' })
  getUser.mockReset().mockResolvedValue({ data: { user: { id: 'me' } }, error: null })
})

describe('an edit', () => {
  it('says where it started and what the form sent before', async () => {
    says({ status: 'saved', actor: 'me', before: {}, after: {} })
    expect(await updateExpenseAction(edit)).toEqual({ success: true })
    expect(rpc).toHaveBeenCalledWith('save_expense', expect.objectContaining({ p_request_id: 'q2', p_version: 3, p_earlier: ['q1'] }))
    expect(background).toHaveBeenCalledTimes(1)
  })
  it('sent again: done, and nobody is told twice', async () => {
    says({ status: 'already_done' })
    expect(await updateExpenseAction(edit)).toEqual({ success: true })
    expect(background).not.toHaveBeenCalled()
  })
  it.each([
    ['名稱', { title: '沾麵' }], ['金額', { amount: 301 }], ['金額', { currency: 'JPY' }], ['付款人', { paid_by: 'mei' }],
    ['付款時間', { paid_at: '2026-01-01T00:01:00+00:00' }], ['備註', { note: 'x' }], ['分擔', { expense_splits: [{ user_id: 'me', amount: 300 }] }],
  ])('blocked: names what differs (%s), and the version to start from', async (field, other) => {
    says({ status: 'conflict', was_saved: false, current: { ...now, ...other } })
    const reply = await updateExpenseAction(edit)
    expect(reply).toEqual({ changed: true, version: 8, error: expect.stringContaining(`不一樣的有：${field}。你填的還沒有存進去`) })
    expect(background).not.toHaveBeenCalled()
  })
  describe('blocked: who paid and who shares it now', () => {
    const told = async (current: object) => {
      says({ status: 'conflict', was_saved: false, current: { ...now, ...current } })
      return ((await updateExpenseAction(edit)) as { error: string }).error
    }
    const shares = (amounts: Record<string, number>) => ({ expense_splits: Object.entries(amounts).map(([user_id, amount]) => ({ user_id, amount })) })

    it('me first, then the others', async () => {
      expect(await told({ paid_by: 'mei' })).toBe('這筆費用剛剛被改過（也可能是你先前送出的那次），現在是「拉麵」NT$300，付款人是張小美，分擔是你 NT$100、張小美 NT$200。和你填的不一樣的有：付款人。你填的還沒有存進去：要改用你填的，請再按一次「儲存變更」；要留著現在的，請按「取消」。')
      expect(members).toHaveBeenCalledWith('trip_members', 't1')
    })
    it('in the currency of the expense; a share of 0 takes no part', async () => {
      expect(await told({ amount: 1000, currency: 'JPY', ...shares({ me: 1000, mei: 0 }) })).toContain('「拉麵」¥1,000，付款人是你，分擔是你 ¥1,000。和你填的')
    })
    it('many: at most three, those that differ from mine before the rest, the others together', async () => {
      inTrip({ me: '林小華', mei: '張小美', a: '甲', b: '乙', c: '丙', guest: '周子晴' })
      expect(await told(shares({ a: 50, b: 40, c: 30, guest: 60, mei: 200, me: 100 })))
        .toContain('分擔是你 NT$100、周子晴 NT$60、甲 NT$50、另外 3 人共 NT$270。')
    })
    it('a name that cannot be read is not guessed', async () => {
      inTrip({ me: '林小華', mei: null })
      const error = await told({ paid_by: 'gone', ...shares({ me: 100, mei: 150, gone: 50 }) })
      expect(error).toContain('「拉麵」NT$300，分擔是你 NT$100、另外 2 人共 NT$200。')
      expect(error).not.toMatch(/付款人是|成員|undefined|null/)
    })
    it.each([
      ['no longer in the trip', { data: [], error: null }],
      ['the members cannot be read', { data: null, error: { message: 'down' } }],
    ])('%s: neither names nor shares, the rest as before', async (_, answer) => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      members.mockResolvedValue(answer)
      expect(await told({ paid_by: 'mei' })).toBe('這筆費用剛剛被改過（也可能是你先前送出的那次），現在是「拉麵」NT$300，和你填的不一樣的有：付款人。你填的還沒有存進去：要改用你填的，請再按一次「儲存變更」；要留著現在的，請按「取消」。')
      log.mockRestore()
    })
    it('nobody can be named: no shares either', async () => {
      expect(await told({ paid_by: 'x', ...shares({ x: 300 }) })).toContain('「拉麵」NT$300，和你填的')
    })
  })
  it('blocked, but it already says the same: done, nobody is told', async () => {
    for (const paid_at of [now.paid_at, '2026-01-01T00:00:31.5+00:00']) {
      says({ status: 'conflict', was_saved: false, current: { ...now, paid_at } })
      expect(await updateExpenseAction(edit)).toEqual({ success: true })
    }
    expect(background).not.toHaveBeenCalled()
  })
  it('does not call it unsaved when it was saved before the other change', async () => {
    says({ status: 'conflict', was_saved: true, current: { ...now, amount: 5 } })
    expect(await updateExpenseAction(edit)).toMatchObject({ error: expect.stringContaining('先前送出的已經存好，之後這筆又被改過') })
    says({ status: 'gone', was_saved: true })
    expect(await updateExpenseAction(edit)).toMatchObject({ changed: true, error: expect.stringContaining('先前有存好') })
  })
  it('of a deleted one: not saved', async () => {
    says({ status: 'gone', was_saved: false })
    expect(await updateExpenseAction(edit)).toEqual({ changed: true, error: expect.stringContaining('已經被刪除，這次改的沒有存') })
  })
  it.each([[{ version: undefined }], [{ version: null }], [{ version: NaN }], [{ version: '3' }], [{ requestId: undefined }], [{ requestId: '' }]])('from an old page (%o): nothing is sent', async missing => {
    expect(await updateExpenseAction({ ...edit, ...missing } as never)).toEqual({ error: expect.stringContaining('沒有存') })
    expect(rpc).not.toHaveBeenCalled()
  })
  it.each([[null], [{}], [{ status: 'conflict' }], [{ status: 'other' }], ['saved']])('answered with %o: nobody knows', async data => {
    says(data)
    expect(await updateExpenseAction(edit)).toMatchObject({ unsure: true })
    expect(background).not.toHaveBeenCalled()
  })
})

describe('a deletion', () => {
  it('of something changed since: refused, with what it is now', async () => {
    says({ status: 'conflict', current: { ...now, amount: 5 } })
    expect(await deleteExpenseAction('e1', 't1', 3)).toEqual({ changed: true, version: 8, error: expect.stringMatching(/現在是「拉麵」NT\$5，所以沒有刪除/) })
    expect(rpc).toHaveBeenCalledWith('drop_expense', { p_expense_id: 'e1', p_version: 3 })
    expect(background).not.toHaveBeenCalled()
  })
  it('without a version: nothing is sent', async () => {
    expect(await deleteExpenseAction('e1', 't1', undefined as never)).toHaveProperty('error')
    expect(rpc).not.toHaveBeenCalled()
  })
  it('answered with nothing: nobody knows', async () => {
    says(null)
    expect(await deleteExpenseAction('e1', 't1', 3)).toMatchObject({ unsure: true })
  })
})

describe('a settlement', () => {
  it.each([
    ['reject', 'approved', '已經確認收款，沒有改成拒絕'], ['confirm', 'rejected', '已經被拒絕，沒有改成確認'],
    ['confirm', 'gone', '已經不在了'], ['reject', 'gone', '已經不在了'],
  ])('%s when it is %s: says what it is, tells nobody', async (what, status, words) => {
    says({ status, changed: false })
    expect(await (what === 'confirm' ? confirmSettlementAction : rejectSettlementAction)('s1', 't1')).toEqual({ changed: true, error: expect.stringContaining(words) })
    expect(background).not.toHaveBeenCalled()
  })
  it('answered the same before: done, nobody is told twice', async () => {
    says({ status: 'rejected', changed: false })
    expect(await rejectSettlementAction('s1', 't1')).toEqual({ success: true })
    expect(background).not.toHaveBeenCalled()
  })
  it('without an answer: nobody knows', async () => {
    says(null)
    expect(await confirmSettlementAction('s1', 't1')).toMatchObject({ unsure: true })
    expect(await rejectSettlementAction('s1', 't1')).toMatchObject({ unsure: true })
  })
})

describe('a new ledger', () => {
  it.each(['created', 'already_done'])('%s: goes to that one', async status => {
    says({ status, trip_id: 't9' })
    expect(await newTrip()).toEqual({ tripId: 't9' })
    expect(rpc).toHaveBeenCalledWith('create_trip_once', expect.objectContaining({ p_request_id: 'q1', p_name: '東京' }))
  })
  it('changed after it was created: says so, and which one it is', async () => {
    says({ status: 'changed', trip_id: 't9' })
    expect(await newTrip()).toEqual({ changed: true, tripId: 't9', error: expect.stringContaining('這次改的沒有存') })
  })
  it('created and deleted since: the next try is another one', async () => {
    says({ status: 'gone', trip_id: 't9' })
    expect(await newTrip()).toMatchObject({ gone: true, error: expect.stringContaining('後來被刪除了') })
  })
  it.each([[null], [{}], ['t9'], [{ status: 'other', trip_id: 't9' }]])('answered with %o: nobody knows', async data => {
    says(data)
    expect(await newTrip()).toMatchObject({ unsure: true })
  })
  it('from an old page, or filled in by somebody else: nothing is sent', async () => {
    expect(await newTrip({})).toEqual({ error: expect.stringContaining('沒有建立') })
    expect(await newTrip({ request_id: 'q1' })).toEqual({ error: expect.stringContaining('帳號換了') })
    expect(await newTrip({ request_id: 'q1', user_id: 'before' })).toEqual({ error: expect.stringContaining('帳號換了') })
    expect(rpc).not.toHaveBeenCalled()
  })
})
