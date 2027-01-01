import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GIVE_UP_AFTER_MS, isWriting, mayInterrupt, write } from '@/lib/write'
import { isRefusal } from '@/lib/utils/rpc-outcome'

const send = vi.fn()
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const remove = () => write('deleteExpense', 'e1', 't1', 1)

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
    expect([body.get('$name'), body.get('$args')]).toEqual(['deleteExpense', '["e1","t1",1]'])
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

describe('mayInterrupt', () => {
  const answerLater = () => {
    let answer!: (response: Response | Promise<never>) => void
    send.mockImplementationOnce(() => new Promise(resolve => { answer = resolve }))
    return (response: Response | Promise<never>) => answer(response)
  }

  it('is true until every write has its answer', async () => {
    const [first, second] = [answerLater(), answerLater()]
    const writes = [remove(), remove()]
    first(reply({ result: { success: true } })); await writes[0]
    expect(mayInterrupt()).toBe(true)
    second(reply({ result: { success: true } })); await writes[1]
    expect(mayInterrupt()).toBe(false)
  })

  it.each([
    ['a refusal', () => reply({ result: { error: 'x' } })],
    ['a 500', () => reply({}, 500)],
    ['a lost connection', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('stays true after %s of one of them, whichever comes last, and is forgotten by the next write', async (_, trouble) => {
    for (const troubleLast of [true, false]) {
      const [first, second] = [answerLater(), answerLater()]
      const writes = [remove(), remove()]
      const fine = () => reply({ result: { success: true } })
      first(troubleLast ? fine() : trouble()); await writes[0]
      second(troubleLast ? trouble() : fine()); await writes[1]
      expect(mayInterrupt()).toBe(true)
      send.mockResolvedValueOnce(fine()); await remove()
      expect(mayInterrupt()).toBe(false)
    }
  })

  it('does not count for ever after a timeout or something that cannot be sent', async () => {
    vi.useFakeTimers()
    send.mockImplementationOnce((_, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))))
    const answer = remove()
    await vi.advanceTimersByTimeAsync(GIVE_UP_AFTER_MS); await answer
    await expect(write('deleteExpense', BigInt(1) as unknown as string, 't1', 1)).rejects.toThrow()
    send.mockResolvedValueOnce(reply({ result: { success: true } })); await remove()
    expect(mayInterrupt()).toBe(false)
  })

  it('is true for what the app sends by itself as well, which is nothing somebody pressed', async () => {
    const answer = answerLater(), saving = write('saveAppleGrant', 'code', null)
    expect([mayInterrupt(), isWriting()]).toEqual([true, false])
    answer(reply({ result: { kept: true } })); await saving
    expect([mayInterrupt(), isWriting()]).toEqual([false, false])
  })

  it('leaves out what only reads', async () => {
    const answer = answerLater()
    const lookup = write('wasRecorded', 'r1')
    expect(mayInterrupt()).toBe(false)
    answer(reply({ result: { recorded: true } })); await lookup
  })
})

describe('isRefusal', () => {
  it.each(['P0001', '23503', '57014', '42501', 'PGRST202', 'PGRST116'])('%s: rolled back', code => expect(isRefusal({ code })).toBe(true))
  it.each([undefined, '', '08006', '57P01', 'PGRST001', 'PGRST003', 'PGRSTX00', '502'])('%s: nobody knows', code => expect(isRefusal({ code })).toBe(false))
})
