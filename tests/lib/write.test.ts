import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GIVE_UP_AFTER_MS, write } from '@/lib/write'
import { isRefusal } from '@/lib/utils/rpc-outcome'

const send = vi.fn()
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const remove = () => write('deleteExpense', 'e1', 't1')

beforeEach(() => {
  vi.stubGlobal('navigator', { onLine: true })
  vi.stubGlobal('fetch', send)
  send.mockReset()
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('write', () => {
  it('passes the answer on', async () => {
    send.mockResolvedValue(reply({ result: { success: true } }))
    expect(await remove()).toEqual({ success: true })
    const body: FormData = send.mock.calls[0][1].body
    expect([body.get('$name'), body.get('$args')]).toEqual(['deleteExpense', '["e1","t1"]'])
  })

  it('sends nothing without a connection, and says so', async () => {
    vi.stubGlobal('navigator', { onLine: false })
    const answer = await remove()
    expect(answer).toEqual({ error: expect.stringContaining('沒有送出') })
    expect(send).not.toHaveBeenCalled()
  })

  it.each([
    ['a lost connection', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a 500', async () => reply({}, 500)],
    ['a page instead of an answer', async () => new Response('<html>')],
    ['an empty answer', async () => reply({})],
  ])('never calls %s a failure, and does not send again', async (_, answer) => {
    send.mockImplementation(answer)
    expect(await remove()).toEqual({ error: expect.stringContaining('不確定'), unsure: true })
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('gives up after a while', async () => {
    vi.useFakeTimers()
    send.mockImplementation((_, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))))
    const answer = remove()
    await vi.advanceTimersByTimeAsync(GIVE_UP_AFTER_MS)
    expect(await answer).toEqual({ error: expect.stringContaining('等太久'), unsure: true })
  })

  it('says that something too large was not sent', async () => {
    send.mockResolvedValue(new Response(null, { status: 413 }))
    expect(await remove()).toEqual({ error: expect.stringContaining('太大，沒有送出') })
  })

  it('knows that a server without this address did nothing', async () => {
    send.mockResolvedValue(new Response('', { status: 404 }))
    expect(await remove()).toEqual({ error: expect.stringContaining('沒有送出') })
  })
})

describe('isRefusal', () => {
  it.each(['P0001', '23503', '57014', '42501', 'PGRST202', 'PGRST116'])('%s: rolled back', code => expect(isRefusal({ code })).toBe(true))
  it.each([undefined, '', '08006', '57P01', 'PGRST001', 'PGRST003', 'PGRSTX00', '502'])('%s: nobody knows', code => expect(isRefusal({ code })).toBe(false))
})
