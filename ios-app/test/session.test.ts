import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSession, type Login } from '../src/session'

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
let serial = 0
const answerFor = (user: string, id: string, expires_in = 3600) => ({ access_token: `x.${encode({ sub: user, session_id: id, n: ++serial })}.y`, refresh_token: `r${serial}`, expires_in })
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

let kept: Map<string, string>
let ask: ReturnType<typeof vi.fn<(path: string, init: RequestInit) => Promise<Response>>>
let leave: ReturnType<typeof vi.fn<(login: Login) => Promise<boolean>>>
const store = {
  read: async (key: string) => kept.get(key),
  write: async (key: string, value: string) => { kept.set(key, value) },
  erase: async (key: string) => { kept.delete(key) },
}
const setUp = () => createSession({ store, ask, leave })
const paths = () => ask.mock.calls.map(([path]) => path)

beforeEach(() => {
  vi.useFakeTimers()
  kept = new Map()
  ask = vi.fn(async () => new Response(null, { status: 204 }))
  leave = vi.fn(async () => true)
})
afterEach(() => { vi.useRealTimers() })

describe('the token', () => {
  it('is used as it is while it is good, and renewed once for everybody who asks', async () => {
    const session = setUp()
    await session.begin(answerFor('hua', 's1'))
    const first = await session.token()
    expect(ask).not.toHaveBeenCalled()
    vi.setSystemTime(Date.now() + 3600_000)
    ask.mockResolvedValue(reply(answerFor('hua', 's1')))
    const all = await Promise.all([session.token(), session.token(), session.token()])
    expect(paths()).toEqual(['/token?grant_type=refresh_token'])
    expect(new Set(all).size).toBe(1)
    expect(all[0]).not.toBe(first)
    expect(JSON.parse(kept.get('login')!).access).toBe(all[0])
    expect(session.getState().phase).toBe('signedIn')
  })
  it.each([
    ['no connection', () => Promise.reject(new TypeError('x'))],
    ['a 500', async () => reply({}, 500)],
    ['a 429', async () => reply({}, 429)],
    ['an odd answer', async () => reply({ access_token: 'x' })],
    ['a page instead of an answer', async () => new Response('<html>')],
    ['no answer at all', () => new Promise<Response>(() => {})],
  ])('%s while renewing does not sign out', async (_, answer) => {
    const session = setUp()
    await session.begin(answerFor('hua', 's1', 1))
    ask.mockImplementation(answer)
    const token = session.token()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await token).toEqual({ access: 'unknown' })
    expect(session.getState()).toEqual({ phase: 'signedIn', user: 'hua' })
    expect(kept.has('login')).toBe(true)
  })
  it('that cannot be renewed any more ends the login, and whose it was stays known', async () => {
    const session = setUp()
    await session.begin(answerFor('hua', 's1', 1))
    ask.mockResolvedValue(reply({ code: 400, error_code: 'refresh_token_not_found' }, 400))
    expect(await session.token()).toEqual({ access: 'login' })
    expect(session.getState()).toEqual({ phase: 'expired', user: 'hua' })
    expect(kept.has('login')).toBe(false)
  })
  it('that was refused although it looked good is renewed', async () => {
    const session = setUp()
    await session.begin(answerFor('hua', 's1'))
    const token = await session.token() as string
    ask.mockResolvedValue(reply(answerFor('hua', 's1')))
    expect(await session.token(token)).not.toBe(token)
    // Another request that was refused with the same old one does not renew again
    await session.token(token)
    expect(ask).toHaveBeenCalledTimes(1)
  })
  it('renewed after signing out is nobody\'s', async () => {
    const session = setUp()
    await session.begin(answerFor('hua', 's1', 1))
    let answer: (response: Response) => void = () => {}
    ask.mockImplementationOnce(() => new Promise(done => { answer = done }))
    const token = session.token()
    ask.mockResolvedValue(reply({}, 401))
    await session.signOut()
    answer(reply(answerFor('hua', 's1')))
    expect(await token).toEqual({ access: 'login' })
    expect(kept.has('login')).toBe(false)
    expect(session.getState().phase).toBe('signedOut')
  })
})

describe('starting', () => {
  it('a Keychain that cannot be read is not the same as signed out', async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error('locked')).mockResolvedValue(undefined)
    const session = createSession({ store: { ...store, read }, ask })
    await session.start()
    expect(session.getState().phase).toBe('locked')
    expect(await session.token()).toEqual({ access: 'unknown' })
    await session.start()
    expect(session.getState().phase).toBe('signedOut')
  })
  it('half a login is none', async () => {
    const session = setUp()
    for (const bad of [null, {}, { ...answerFor('hua', 's1'), refresh_token: '' }, { ...answerFor('hua', 's1'), expires_in: undefined }, { ...answerFor('hua', ''), }]) await expect(session.begin(bad)).rejects.toThrow()
    expect(kept.size).toBe(0)
  })
})

describe('signing out', () => {
  it('removes the phone first, then ends only this login', async () => {
    const session = setUp()
    await session.begin(answerFor('hua', 's1'))
    leave.mockImplementation(async () => { expect(ask).not.toHaveBeenCalled(); return true })
    await session.signOut()
    expect(leave).toHaveBeenCalledTimes(1)
    expect(paths()).toEqual(['/logout?scope=local'])
    expect(kept.size).toBe(0)
  })
  it('without a connection signs out here, and tells the server before anybody else signs in', async () => {
    const session = setUp()
    await session.begin(answerFor('hua', 's1'))
    leave.mockResolvedValue(false)
    ask.mockRejectedValue(new TypeError('x'))
    await session.signOut()
    expect(session.getState()).toEqual({ phase: 'signedOut', user: null })
    expect([...kept.keys()]).toEqual(['leaving'])
    // Closed and opened again: still nobody
    const later = setUp()
    await later.start()
    expect(later.getState().phase).toBe('signedOut')
    ask.mockImplementation(async () => { expect(kept.has('login')).toBe(false); return new Response(null, { status: 204 }) })
    await later.begin(answerFor('mei', 's2'))
    expect(paths().at(-1)).toBe('/logout?scope=local')
    expect([...kept.keys()]).toEqual(['login'])
    expect(later.getState().user).toBe('mei')
  })
})
