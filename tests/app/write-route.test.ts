import { beforeEach, describe, expect, it, vi } from 'vitest'

const { rpc, sendPush, getUser, ledger } = vi.hoisted(() => {
  const rpc = vi.fn()
  // The database refuses a table like it refuses a function
  const query = { select: () => query, eq: () => query, order: () => query, maybeSingle: () => rpc() }
  return { rpc, sendPush: vi.fn(), getUser: vi.fn(), ledger: () => query }
})
vi.mock('next/server', () => ({ after: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/push', () => ({ sendPushToUsers: sendPush }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc,
    auth: { getUser },
    from: (table: string) => table === 'trips' ? ledger() : { select: () => ({ in: () => ({ not: async () => ({ data: [] }) }) }) },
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

beforeEach(() => { rpc.mockReset(); sendPush.mockReset(); getUser.mockReset().mockResolvedValue({ data: { user: { id: 'me' } }, error: null }) })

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
    await vi.waitFor(() => expect(sendPush).toHaveBeenCalled())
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
    expect(await result(post('deleteExpense', ['e1', 't1', 1]))).toMatchObject({ unsure: true })
  })

  describe('a body over the limit', () => {
    const large = (headers: Record<string, string>) => {
      let read = 0
      const body = new ReadableStream({ pull(controller) { read += 65_536; controller.enqueue(new Uint8Array(65_536)); if (read > 5_000_000) controller.close() } })
      const request = new Request('http://localhost/api/write', { method: 'POST', body, duplex: 'half', headers: { 'x-write': '1', 'content-type': 'multipart/form-data; boundary=x', ...headers } } as RequestInit)
      return { answer: POST(request), read: () => read }
    }
    it.each([['announced', { 'content-length': '5000000' }], ['not announced', {}], ['announced wrongly', { 'content-length': '10' }], ['no number', { 'content-length': 'x' }]])('%s: 413, without reading it all', async (_, headers) => {
      const { answer, read } = large(headers as Record<string, string>)
      expect((await answer).status).toBe(413)
      expect(read()).toBeLessThan(600_000)
    })
    it('leaves room for the largest photo', async () => {
      const body = new FormData()
      body.set('image', new Blob([new Uint8Array(100 * 1024)]), 'avatar.jpg')
      body.set('$name', 'uploadAvatar'); body.set('$args', '[null]'); body.set('$form', '1')
      rpc.mockResolvedValue({ error: null })
      expect(await result(POST(new Request('http://localhost/api/write', { method: 'POST', body, headers: { 'x-write': '1' } })))).toEqual({ success: true })
    })
  })

  describe('who is asking', () => {
    const denied = { data: null, error: { code: '42501', message: 'permission denied for function delete_expense' } }
    it.each(['PGRST301', 'PGRST303'])('%s: sign in again', async code => {
      rpc.mockResolvedValue({ data: null, error: { code, message: 'JWT expired' } })
      expect(await result(post('deleteExpense', ['e1', 't1', 1]))).toMatchObject({ error: expect.stringContaining('請重新登入') })
      expect(await result(post('mergeOfflineMember', ['t1', 'o1', 'u1', 'v', {}]))).toMatchObject({ error: expect.stringContaining('請重新登入') })
    })
    it('42501 of somebody signed out: sign in again', async () => {
      rpc.mockResolvedValue(denied)
      getUser.mockResolvedValue({ data: { user: null }, error: { name: 'AuthSessionMissingError' } })
      expect(await result(post('deleteExpense', ['e1', 't1', 1]))).toMatchObject({ error: expect.stringContaining('請重新登入') })
    })
    it('42501 of somebody signed in: no permission, and nothing in English', async () => {
      rpc.mockResolvedValue(denied)
      const { error } = await result(post('deleteExpense', ['e1', 't1', 1]))
      expect(error).toContain('沒有權限')
      expect(error).not.toMatch(/登入|[a-z]/)
    })
    const signedOut: [string, object | null][] = [
      ['no session', { name: 'AuthSessionMissingError', status: 400 }], ['a 401', { status: 401 }], ['a 403', { status: 403 }],
      ['a login that cannot be renewed', { status: 400, code: 'refresh_token_not_found' }],
    ]
    const noAnswer: [string, object][] = [
      ['no connection', { name: 'AuthRetryableFetchError', status: 0 }], ['a 500', { name: 'AuthApiError', status: 500 }], ['a 429', { name: 'AuthApiError', status: 429 }],
    ]
    // Refused by the database, and asked before anything is written
    const asks: [string, unknown[]][] = [['deleteExpense', ['e1', 't1', 1]], ['createExpense', [expense]], ['deleteTrip', ['t1']], ['deletePaymentAccount', [{ requestId: 'q1', versions: { payment: 1 }, earlier: [] }, 'me']], ['switchAvatar', [null, 'text']]]
    it.each(signedOut)('%s: sign in again', async (_, error) => {
      rpc.mockResolvedValue(denied)
      getUser.mockResolvedValue({ data: { user: null }, error })
      for (const [name, args] of asks) expect((await result(post(name, args))).error, name).toContain('請重新登入')
    })
    it.each(noAnswer)('%s: cannot connect, nothing about signing in', async (_, error) => {
      rpc.mockResolvedValue(denied)
      getUser.mockResolvedValue({ data: { user: null }, error })
      for (const [name, args] of asks) {
        const reply = await result(post(name, args))
        expect(reply.error, name).toContain('現在連不上，沒有存')
        expect(reply.error, name).not.toContain('登入')
      }
    })
    it('asking fails altogether: the same', async () => {
      getUser.mockRejectedValue(new Error('x'))
      expect((await result(post('createExpense', [expense]))).error).toContain('現在連不上，沒有存')
    })
  })

  it('writes nothing for a form that somebody else filled in', async () => {
    for (const [name, args] of [['createExpense', expense], ['createSettlement', { ...expense, toUser: 'friend' }]] as const) {
      expect(await result(post(name, [{ ...args, userId: 'before' }]))).toEqual({ error: expect.stringContaining('帳號換了') })
    }
    expect(rpc).not.toHaveBeenCalled()
  })
})
