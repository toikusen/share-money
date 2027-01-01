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
    const left = session.signOut()
    await vi.advanceTimersByTimeAsync(0)
    answer(reply(answerFor('hua', 's1')))
    expect(await token).toEqual({ access: 'login' })
    await left
    expect(kept.has('login')).toBe(false)
    expect(session.getState().phase).toBe('signedOut')
  })
  it('of somebody who signed in meanwhile never goes to a request from before', async () => {
    const session = setUp()
    await session.begin(answerFor('hua', 's1', 1))
    const renewals: ((response: Response) => void)[] = []
    ask.mockImplementation(path => path.startsWith('/token') ? new Promise(done => { renewals.push(done) }) : Promise.resolve(new Response(null, { status: 204 })))
    const before = session.token()
    const left = session.signOut()
    // His takes too long: given up, and asked for once more
    await vi.advanceTimersByTimeAsync(10_000)
    renewals[1](reply({}, 401))
    await left
    await session.begin(answerFor('mei', 's2', 1))
    // Hers needs a new token too, and does not wait for his
    const hers = session.token()
    await vi.advanceTimersByTimeAsync(0)
    renewals[0](reply(answerFor('hua', 's1')))
    expect(await before).toEqual({ access: 'login' })
    const fresh = answerFor('mei', 's2')
    renewals[2](reply(fresh))
    expect(await hers).toBe(fresh.access_token)
    // Refused as the one before, asked again as her
    expect(await session.token('his token', 's1')).toEqual({ access: 'login' })
    expect(await session.token('his token', 's2')).toBe(fresh.access_token)
  })
  it('is not given out when the login is left while it is being kept', async () => {
    let hold: Promise<void> | null = null
    const session = createSession({ store: { ...store, write: async (key, value) => { if (key === 'login' && hold) await hold; kept.set(key, value) } }, ask })
    await session.begin(answerFor('hua', 's1', 1))
    ask.mockImplementation(async path => path.startsWith('/token') ? reply(answerFor('hua', 's1')) : new Response(null, { status: 204 }))
    let go = () => {}
    hold = new Promise(done => { go = done })
    const token = session.token()
    await vi.advanceTimersByTimeAsync(0)
    const left = session.signOut()
    go()
    expect(await token).toEqual({ access: 'login' })
    await left
    expect(kept.size).toBe(0)
  })
  it('whose answer begins but never ends is given up, and the next one can be renewed', async () => {
    const session = setUp()
    await session.begin(answerFor('hua', 's1', 1))
    ask.mockResolvedValueOnce(new Response(new ReadableStream()))
    const token = session.token()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await token).toEqual({ access: 'unknown' })
    const fresh = answerFor('hua', 's1')
    ask.mockResolvedValue(reply(fresh))
    expect(await session.token()).toBe(fresh.access_token)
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
  it('half a login that was kept is none', async () => {
    for (const bad of ['{}', '{"access":"x"}', 'null', '{']) {
      kept.set('login', bad)
      const session = setUp()
      await session.start()
      expect(session.getState()).toEqual({ phase: 'signedOut', user: null })
    }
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

  const leavers = () => (JSON.parse(kept.get('leaving') ?? '[]') as Login[]).map(l => l.user)
  const whoIn = (init: RequestInit) => JSON.parse(Buffer.from(new Headers(init.headers).get('authorization')!.split('.')[1], 'base64url').toString()).sub as string
  const asKept = (user: string, id: string): Login => ({ access: answerFor(user, id).access_token, refresh: 'r', expiresAt: Date.now() + 3600_000, user, id })

  it('two people without a connection: the server hears of both, and one that fails does not stop the other', async () => {
    ask.mockRejectedValue(new TypeError('x'))
    const session = setUp()
    await session.begin(answerFor('hua', 's1'))
    await session.signOut()
    await session.begin(answerFor('mei', 's2'))
    await session.signOut()
    expect(leavers()).toEqual(['hua', 'mei'])
    ask.mockImplementation(async (_, init) => new Response(null, { status: whoIn(init) === 'hua' ? 500 : 204 }))
    const later = setUp()
    await later.start()
    expect(await later.finishLeaving()).toBe(false)
    expect(leavers()).toEqual(['hua'])
    ask.mockResolvedValue(new Response(null, { status: 204 }))
    expect(await later.finishLeaving()).toBe(true)
    expect(kept.size).toBe(0)
  })
  it('a late answer about one only takes that one off, and one added meanwhile has its turn', async () => {
    const answers: Record<string, (response: Response) => void> = {}
    const heard: string[] = []
    ask.mockImplementation((_, init) => new Promise(done => { const who = whoIn(init); heard.push(who); answers[who] = done }))
    kept.set('leaving', JSON.stringify([asKept('hua', 's1')]))
    const session = setUp()
    await session.start()
    await vi.advanceTimersByTimeAsync(0)
    const begun = session.begin(answerFor('mei', 's2'))
    await vi.advanceTimersByTimeAsync(5_000)
    await begun
    ask.mockClear()
    const again = session.finishLeaving()
    await vi.advanceTimersByTimeAsync(0)
    const left = session.signOut()
    await vi.advanceTimersByTimeAsync(0)
    expect(leavers()).toEqual(['hua', 'mei'])
    // Shared: nobody is told about twice at the same time
    expect(ask).toHaveBeenCalledTimes(1)
    answers.hua(new Response(null, { status: 204 }))
    await vi.advanceTimersByTimeAsync(0)
    expect(leavers()).toEqual(['mei'])
    answers.mei(new Response(null, { status: 204 }))
    await left
    expect(await again).toBe(true)
    expect(heard).toEqual(['hua', 'hua', 'mei'])
    expect(kept.size).toBe(0)
  })
  it('a slow sign-out of one does not take the next one, who left without a connection, off the list', async () => {
    let end: (response: Response) => void = () => {}
    ask.mockImplementationOnce(() => new Promise(done => { end = done }))
    kept.set('leaving', JSON.stringify([asKept('hua', 's1')]))
    const session = setUp()
    await session.start()
    await vi.advanceTimersByTimeAsync(1)
    const begun = session.begin(answerFor('mei', 's2'))
    await vi.advanceTimersByTimeAsync(10_000)
    await begun
    ask.mockRejectedValue(new TypeError('x'))
    await session.signOut()
    expect(leavers()).toContain('mei')
    end(new Response(null, { status: 204 }))
    await vi.advanceTimersByTimeAsync(1)
    expect(leavers()).toContain('mei')
  })
  it('reads the one login that earlier versions kept', async () => {
    kept.set('leaving', JSON.stringify(asKept('hua', 's1')))
    const session = setUp()
    await session.start()
    expect(await session.finishLeaving()).toBe(true)
    expect(paths()).toEqual(['/logout?scope=local'])
    expect(kept.size).toBe(0)
  })
  it.each(['', '{', 'null', '7', '"x"', '{}', '[null,{"id":"s1"}]'])('a damaged list (%s) does not keep the app from opening', async damaged => {
    kept.set('leaving', damaged)
    kept.set('login', JSON.stringify(asKept('mei', 's2')))
    const session = setUp()
    await session.start()
    expect(session.getState()).toEqual({ phase: 'signedIn', user: 'mei' })
    expect(await session.finishLeaving()).toBe(true)
    await session.signOut()
    expect(paths()).toEqual(['/logout?scope=local'])
    expect(kept.size).toBe(0)
  })
  it('a list that is no text any more does not either; one that cannot be read now is not taken for empty', async () => {
    let trouble = 'unreadable'
    const read = async (key: string) => { if (key === 'leaving') throw new Error(trouble); return kept.get(key) }
    kept.set('login', JSON.stringify(asKept('mei', 's2')))
    const session = createSession({ store: { ...store, read }, ask })
    await session.start()
    expect(session.getState().phase).toBe('signedIn')
    trouble = 'Keychain -25308'
    const other = createSession({ store: { ...store, read }, ask })
    await other.start()
    expect(other.getState().phase).toBe('locked')
  })
  it('the Keychain does not let go of the login: signed out all the same after opening again', async () => {
    let stuck = true
    const erase = async (key: string) => { if (stuck && key === 'login') throw new Error('Keychain'); kept.delete(key) }
    const open = () => createSession({ store: { ...store, erase }, ask, leave })
    const session = open()
    await session.begin(answerFor('hua', 's1'))
    await session.signOut()
    expect(kept.has('login')).toBe(true)
    const later = open()
    await later.start()
    expect(later.getState()).toEqual({ phase: 'signedOut', user: null })
    expect(await later.token()).toEqual({ access: 'login' })
    stuck = false
    await later.finishLeaving()
    await later.finishLeaving()
    expect(kept.size).toBe(0)
  })
  it('what is left of somebody before never takes away the login after it', async () => {
    let stuck = true
    const session = createSession({ store: { ...store, erase: async key => { if (stuck) throw new Error('Keychain'); kept.delete(key) } }, ask })
    await session.begin(answerFor('hua', 's1'))
    await session.signOut()
    await session.begin(answerFor('mei', 's2'))
    stuck = false
    await session.finishLeaving()
    expect([...kept.keys()]).toEqual(['login'])
    expect(JSON.parse(kept.get('login')!).user).toBe('mei')
  })
  it('the Keychain does not take the list: the server is told all the same', async () => {
    const session = createSession({ store: { ...store, write: async (key, value) => { if (key === 'leaving') throw new Error('Keychain'); kept.set(key, value) } }, ask, leave })
    await session.begin(answerFor('hua', 's1'))
    await session.signOut()
    expect(leave).toHaveBeenCalledTimes(1)
    expect(paths()).toEqual(['/logout?scope=local'])
    expect(kept.size).toBe(0)
  })
})

describe('another way to sign in is linked', () => {
  const signedIn = async () => { const session = setUp(); await session.begin(answerFor('hua', 's1')); return session }
  it('the new login takes the place of the old one, which is signed out', async () => {
    const session = await signedIn(), old = await session.token()
    expect(await session.replace('s1', answerFor('hua', 's2'))).toBe('linked')
    await session.finishLeaving()
    expect([session.id(), session.getState()]).toEqual(['s2', { phase: 'signedIn', user: 'hua' }])
    expect(JSON.parse(kept.get('login')!).id).toBe('s2')
    expect(ask.mock.calls).toEqual([['/logout?scope=local', expect.objectContaining({ headers: { authorization: `Bearer ${old}` } })]])
    expect(kept.has('leaving')).toBe(false)
  })
  it('what was asked for before goes on as the same person', async () => {
    const session = await signedIn()
    await session.replace('s1', answerFor('hua', 's2'))
    expect(typeof await session.token(undefined, 's1')).toBe('string')
    await session.begin(answerFor('mei', 's3'))
    expect(await session.token(undefined, 's1')).toEqual({ access: 'login' })
  })
  it.each([
    ['signed out meanwhile', async (session: ReturnType<typeof setUp>) => { await session.signOut() }, null],
    ['somebody else came', async (session: ReturnType<typeof setUp>) => { await session.begin(answerFor('mei', 's9')) }, 's9'],
  ])('%s: the late answer changes nothing and is signed out', async (_, meanwhile, id) => {
    const session = await signedIn()
    await meanwhile(session)
    ask.mockClear()
    const late = answerFor('hua', 's2')
    expect(await session.replace('s1', late)).toBe('gone')
    await session.finishLeaving()
    expect(session.id()).toBe(id)
    expect(ask.mock.calls.map(([, init]) => init.headers)).toEqual([{ authorization: `Bearer ${late.access_token}` }])
    expect(kept.get('login') ?? '').not.toContain('s2')
  })
  it('signed out while it is being stored: nobody is signed in the next time', async () => {
    const session = await signedIn(), replacing = session.replace('s1', answerFor('hua', 's2'))
    await session.signOut()
    expect(await replacing).toBe('gone')
    expect([session.id(), kept.has('login')]).toEqual([null, false])
  })
  it('for somebody else: not taken', async () => {
    const session = await signedIn()
    const other = answerFor('mei', 's2')
    expect(await session.replace('s1', other)).toBe('other')
    await session.finishLeaving()
    expect([session.id(), session.getState().user]).toEqual(['s1', 'hua'])
    expect(ask.mock.calls.map(([, init]) => init.headers)).toEqual([{ authorization: `Bearer ${other.access_token}` }])
  })
  it('the Keychain does not take the new login: linked all the same, and the old one goes on', async () => {
    let full = false
    const session = createSession({ store: { ...store, write: async (key, value) => { if (full && key === 'login') throw new Error('Keychain'); kept.set(key, value) } }, ask, leave })
    await session.begin(answerFor('hua', 's1'))
    full = true
    expect(await session.replace('s1', answerFor('hua', 's2'))).toBe('linked')
    expect(session.id()).toBe('s1')
  })
  it('who came in with Apple still did, also after the app was closed', async () => {
    const session = setUp()
    await session.begin(answerFor('hua', 's1'), 'apple-1')
    await session.replace('s1', answerFor('hua', 's2'))
    expect([session.id(), session.apple(), JSON.parse(kept.get('login')!).apple]).toEqual(['s2', 'apple-1', 'apple-1'])
  })
  it('an answer that is no login: nothing changes', async () => {
    const session = await signedIn()
    await expect(session.replace('s1', {})).rejects.toThrow()
    expect(session.id()).toBe('s1')
  })
})

it('who signed in with Apple is remembered when the token is renewed', async () => {
  const session = setUp()
  await session.begin(answerFor('hua', 's1', 1), 'apple-1')
  ask.mockResolvedValue(reply(answerFor('hua', 's1')))
  await session.token()
  expect([session.apple(), JSON.parse(kept.get('login')!).apple]).toEqual(['apple-1', 'apple-1'])
  await session.begin(answerFor('hua', 's2'))
  expect(session.apple()).toBeNull()
})

describe('signing out while the token is being renewed', () => {
  /** Ends a login only with the newest token, and takes each refresh token once. The first renewal is answered by `answer`. */
  function server() {
    const fresh = answerFor('hua', 's1'), told: (string | null)[] = []
    let first: ((response: Response) => void) | null = null, renewals = 0
    ask.mockImplementation(async (path, init) => {
      if (path.startsWith('/token')) return renewals++ ? reply({ code: 400, error_code: 'refresh_token_already_used' }, 400) : new Promise(done => { first = done })
      const token = new Headers(init.headers).get('authorization')
      told.push(token)
      return new Response(null, { status: token === `Bearer ${fresh.access_token}` ? 204 : 401 })
    })
    return { told, fresh, answer: (response = reply(fresh)) => first!(response), renewals: () => renewals }
  }
  const settle = () => vi.advanceTimersByTimeAsync(0)
  /** Nobody is signed in, also after the app was closed, and nothing is left to tell */
  async function gone(session: ReturnType<typeof setUp>) {
    expect([session.getState(), session.id()]).toEqual([{ phase: 'signedOut', user: null }, null])
    expect([...kept.keys()]).toEqual([])
    const later = setUp()
    await later.start()
    expect(later.getState().phase).toBe('signedOut')
  }

  it.each([['before the list is gone through', 0], ['while it is', 1]])('the new token is there first, %s: the server is told with it', async (_, failures) => {
    let erased = () => {}, times = 0
    const erase = async (key: string) => {
      if (key === 'login' && times++ < failures) throw new Error('Keychain')
      if (key === 'login') await new Promise<void>(done => { erased = done })
      kept.delete(key)
    }
    const session = createSession({ store: { ...store, erase }, ask, leave }), { told, fresh, answer } = server()
    await session.begin(answerFor('hua', 's1', 1))
    const token = session.token()
    const left = session.signOut()
    await settle()
    answer()
    expect(await token).toEqual({ access: 'login' })
    erased()
    await left
    await settle()
    expect(told).toEqual([`Bearer ${fresh.access_token}`])
    await gone(session)
  })
  it('the sign-out is there first: the old token is not used next to the renewal, and the new one ends the login', async () => {
    const session = setUp(), { told, fresh, answer, renewals } = server()
    await session.begin(answerFor('hua', 's1', 1))
    const token = session.token()
    const left = session.signOut()
    await settle()
    expect([session.getState().phase, kept.has('login'), renewals()]).toEqual(['signedOut', false, 1])
    answer()
    expect(await token).toEqual({ access: 'login' })
    await left
    await settle()
    expect(told).toEqual([`Bearer ${fresh.access_token}`])
    expect(leave.mock.calls.map(([login]) => login.access)).toEqual([fresh.access_token])
    await gone(session)
  })
  it('the old token is refused while the new one is on its way: that login has not ended yet', async () => {
    const session = setUp(), { told, fresh, answer } = server(), old = answerFor('hua', 's1')
    await session.begin(old)
    const token = session.token(old.access_token)
    const left = session.signOut()
    await settle()
    expect(JSON.parse(kept.get('leaving')!)).toHaveLength(1)
    answer()
    await token
    await left
    await settle()
    expect(told).toEqual([old, fresh].map(login => `Bearer ${login.access_token}`))
    await gone(session)
  })
  it('the renewal brings nothing: the sign-out is tried again right after it', async () => {
    const session = setUp(), { answer, renewals } = server()
    await session.begin(answerFor('hua', 's1', 1))
    const token = session.token()
    const left = session.signOut()
    await settle()
    answer(reply({}, 500))
    await token
    await left
    await settle()
    // Now it is certain that this token is of no use
    expect(renewals()).toBe(2)
    await gone(session)
  })
  it.each([['needs a new one', 1], ['was refused although it looked good', 3600]])('somebody else signs in only after the login before has ended, whose token %s', async (_, lasts) => {
    const session = setUp(), { told, fresh, answer } = server(), old = answerFor('hua', 's1', lasts)
    await session.begin(old)
    const token = session.token(old.access_token)
    void session.signOut()
    await settle()
    const begun = session.begin(answerFor('mei', 's2'))
    await vi.advanceTimersByTimeAsync(9_000)
    expect([session.getState().phase, kept.has('login')]).toEqual(['signedOut', false])
    answer()
    expect(await token).toEqual({ access: 'login' })
    await begun
    expect(told.at(-1)).toBe(`Bearer ${fresh.access_token}`)
    await settle()
    expect([session.getState(), session.id()]).toEqual([{ phase: 'signedIn', user: 'mei' }, 's2'])
    expect([...kept.keys()]).toEqual(['login'])
    expect(JSON.parse(kept.get('login')!).user).toBe('mei')
  })
  it('the renewal of the login before takes too long: somebody else gets in after 10 seconds, and theirs stays', async () => {
    const session = setUp()
    await session.begin(answerFor('hua', 's1', 1))
    ask.mockImplementation(() => new Promise<Response>(() => {}))
    void session.token()
    void session.signOut()
    await settle()
    const begun = vi.fn(), beginning = session.begin(answerFor('mei', 's2')).then(begun)
    await vi.advanceTimersByTimeAsync(9_999)
    expect(begun).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await beginning
    // Still to be told, once there is a connection
    expect(JSON.parse(kept.get('leaving')!)).toMatchObject([{ id: 's1' }])
    await vi.advanceTimersByTimeAsync(30_000)
    ask.mockResolvedValue(reply({ error_code: 'refresh_token_not_found' }, 400))
    expect(await session.finishLeaving()).toBe(true)
    expect([session.getState(), session.id()]).toEqual([{ phase: 'signedIn', user: 'mei' }, 's2'])
    expect([...kept.keys()]).toEqual(['login'])
  })
})
