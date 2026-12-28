import { beforeEach, describe, expect, it, vi } from 'vitest'

const { rpc, sendPush, user } = vi.hoisted(() => ({ rpc: vi.fn(), sendPush: vi.fn(), user: { id: 'me' } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/push', () => ({ sendPushToUsers: sendPush }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc,
    auth: { getUser: async () => ({ data: { user } }) },
    from: () => ({ select: () => ({ in: () => ({ not: async () => ({ data: [] }) }) }) }),
  }),
}))
import { POST } from '@/app/api/write/route'

const expense = { requestId: 'r1', userId: 'me', tripId: 't1', title: '拉麵', amount: 10, currency: 'TWD', paidBy: 'me', paidAt: '2026-01-01T00:00:00Z', splits: [{ user_id: 'friend', amount: 10 }] }

function post(name: string, args: unknown[], headers: Record<string, string> = { 'x-write': '1' }) {
  const body = new FormData()
  body.set('$name', name)
  body.set('$args', JSON.stringify(args))
  return POST(new Request('http://localhost/api/write', { method: 'POST', body, headers }))
}
const result = async (response: Promise<Response>) => (await (await response).json()).result

beforeEach(() => { rpc.mockReset(); sendPush.mockReset() })

describe('POST /api/write', () => {
  it('refuses other sites and unknown names', async () => {
    expect((await post('createExpense', [expense], {})).status).toBe(403)
    expect((await post('createExpense', [expense], { 'x-write': '1', 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    expect((await post('constructor', [])).status).toBe(404)
    expect(rpc).not.toHaveBeenCalled()
  })

  it('records with the number of the form and tells people once', async () => {
    rpc.mockResolvedValueOnce({ data: 'created', error: null }).mockResolvedValueOnce({ data: 'already_done', error: null })
    expect(await result(post('createExpense', [expense]))).toEqual({ success: true })
    expect(await result(post('createExpense', [expense]))).toEqual({ success: true })
    expect(rpc).toHaveBeenCalledWith('create_expense_once', expect.objectContaining({ p_request_id: 'r1' }))
    expect(sendPush).toHaveBeenCalledTimes(1)
  })

  it('says that the edited version was not saved', async () => {
    rpc.mockResolvedValue({ data: 'changed', error: null })
    expect(await result(post('createExpense', [expense]))).toEqual({ error: expect.stringContaining('這次改的沒有存'), changed: true })
  })

  it('takes an empty answer from the database for no answer', async () => {
    rpc.mockResolvedValue({ data: null, error: null })
    expect(await result(post('createExpense', [expense]))).toMatchObject({ unsure: true })
  })

  it('takes a lost connection to the database for no answer', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'TypeError: fetch failed', code: '' } })
    expect(await result(post('deleteExpense', ['e1', 't1']))).toMatchObject({ unsure: true })
  })

  it('writes nothing for a form that somebody else filled in', async () => {
    for (const [name, args] of [['createExpense', expense], ['createSettlement', { ...expense, toUser: 'friend' }]] as const) {
      expect(await result(post(name, [{ ...args, userId: 'before' }]))).toEqual({ error: expect.stringContaining('帳號換了') })
    }
    expect(rpc).not.toHaveBeenCalled()
  })
})
