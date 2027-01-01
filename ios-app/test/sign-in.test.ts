import { beforeEach, describe, expect, it, vi } from 'vitest'

// Apple's and Google's windows, Auth and the website as stand-ins; the login itself is the real one.
const { native, ask, write, refresh, kept } = vi.hoisted(() => ({
  kept: new Map<string, string>(),
  native: { signInWithApple: vi.fn(), signInWithGoogle: vi.fn(), appleState: vi.fn(), read: vi.fn(), write: vi.fn(), erase: vi.fn() },
  ask: vi.fn<(path: string, init: RequestInit) => Promise<Response>>(), write: vi.fn(), refresh: vi.fn(),
}))
vi.mock('@app/native', () => ({ native }))
vi.mock('@/lib/write', () => ({ write }))
vi.mock('@/lib/utils/refresh', () => ({ pageRefresh: { request: refresh } }))
vi.mock('@app/stand-ins/app-update', () => ({ showLatest: () => {} }))
vi.mock('@app/boot', async () => {
  const { createSession } = await import('../src/session')
  const store = { read: async (key: string) => kept.get(key), write: async (key: string, value: string) => { kept.set(key, value) }, erase: async (key: string) => { kept.delete(key) } }
  return { askAuth: ask, session: createSession({ store, ask }) }
})
const local = new Map<string, string>()
vi.stubGlobal('localStorage', { getItem: (key: string) => local.get(key) ?? null, setItem: (key: string, value: string) => { local.set(key, value) }, removeItem: (key: string) => { local.delete(key) } })
const phone = { onLine: true }
vi.stubGlobal('navigator', phone)

import { createHash } from 'node:crypto'
import { session } from '../src/boot'
import { deletion } from '../src/deletion'
import { appleState, checkApple, finishApple, forgetApple, link, signInWithProvider, stoppedUsingApple, waysToSignIn } from '../src/sign-in'

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
let serial = 0
const login = (user = 'hua', id = `s${++serial}`) => ({ access_token: `x.${encode({ sub: user, session_id: id, n: ++serial })}.y`, refresh_token: `r${serial}`, expires_in: 3600 })
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
/** What Auth answers by the beginning of the path; signing out always works */
let auth: Record<string, () => Response | Promise<Response>>
const sent = (path: string) => ask.mock.calls.filter(([p]) => p.startsWith(path)).map(([, init]) => JSON.parse(String(init.body ?? '{}')))
const unsaved = () => JSON.parse(kept.get('apple-unsaved') ?? 'null')

beforeEach(async () => {
  auth = { '/token': () => reply(login()), '/user': () => reply({ identities: [{ provider: 'google' }] }) }
  ask.mockReset().mockImplementation(async path => Object.entries(auth).find(([start]) => path.startsWith(start))?.[1]() ?? new Response(null, { status: 204 }))
  await session.signOut()
  kept.clear(); await finishApple(); ask.mockClear(); local.clear(); phone.onLine = true
  write.mockReset().mockResolvedValue({ success: true, kept: true, named: false })
  refresh.mockReset().mockResolvedValue(undefined)
  native.signInWithApple.mockReset().mockResolvedValue({ idToken: 'apple-token', code: 'c1', name: '王小明', user: 'apple-1' })
  native.signInWithGoogle.mockReset().mockResolvedValue({ idToken: 'google-token' })
  native.appleState.mockReset().mockResolvedValue({ state: 'authorized' })
  native.read.mockReset().mockImplementation(async ({ key }) => kept.has(key) ? { value: kept.get(key) } : {})
  native.write.mockReset().mockImplementation(async ({ key, value }) => { kept.set(key, value) })
  native.erase.mockReset().mockImplementation(async ({ key }) => { kept.delete(key) })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe.each(['apple', 'google'] as const)('signing in with %s', provider => {
  const opens = () => provider === 'apple' ? native.signInWithApple : native.signInWithGoogle
  it('the hash goes to them, the number itself to Auth', async () => {
    expect(await signInWithProvider(provider)).toBeNull()
    const [body] = sent('/token')
    expect(body).toEqual({ provider, id_token: `${provider}-token`, nonce: expect.stringMatching(/^[0-9a-f]{64}$/) })
    expect(opens()).toHaveBeenCalledExactlyOnceWith({ nonce: createHash('sha256').update(body.nonce).digest('hex') })
    expect([session.getState().phase, session.apple()]).toEqual(['signedIn', provider === 'apple' ? 'apple-1' : null])
  })
  it('the window was closed: nothing is said or sent', async () => {
    opens().mockRejectedValue({ code: 'CANCELLED' })
    expect([await signInWithProvider(provider), ask.mock.calls.length]).toEqual([null, 0])
  })
  it('no connection: says so and opens nothing', async () => {
    phone.onLine = false
    expect(await signInWithProvider(provider)).toContain('沒有網路')
    expect(opens()).not.toHaveBeenCalled()
  })
  it.each<[string, () => void]>([
    ['the window fails', () => opens().mockRejectedValue({ code: 'FAILED' })],
    ['the connection breaks', () => { auth['/token'] = () => Promise.reject(new TypeError('x')) }],
    ['a 500', () => { auth['/token'] = () => reply({}, 500) }],
    ['refused', () => { auth['/token'] = () => reply({ error_code: 'bad_id_token' }, 400) }],
    ['half a login', () => { auth['/token'] = () => reply({ access_token: 'x' }) }],
  ])('%s: says so, and nobody is signed in', async (_, fail) => {
    fail()
    expect(await signInWithProvider(provider)).toMatch(/沒有登入成功|不正確/)
    expect([session.id(), kept.has('login'), appleState.get().naming]).toEqual([null, false, false])
  })
})

describe('what Apple gave', () => {
  it('is in the Keychain before the login counts, and gone once the server has it', async () => {
    auth['/token'] = () => { expect(unsaved()).toMatchObject({ code: 'c1', name: '王小明', apple: 'apple-1' }); return reply(login()) }
    await signInWithProvider('apple')
    expect(appleState.get().naming).toBe(true)
    await finishApple()
    expect(write).toHaveBeenCalledExactlyOnceWith('saveAppleGrant', 'c1', '王小明')
    expect([unsaved(), appleState.get()]).toEqual([null, { naming: false, unsaved: false }])
    expect(refresh).not.toHaveBeenCalled()
  })
  it('the name was taken over: the pages are read again before anybody is asked for one', async () => {
    write.mockResolvedValue({ success: true, kept: true, named: true })
    refresh.mockImplementation(async () => { expect(appleState.get().naming).toBe(true) })
    await signInWithProvider('apple'); await finishApple()
    expect(refresh).toHaveBeenCalledOnce()
  })
  it.each([
    ['no answer', { error: 'x', unsure: true }], ['not sent', { error: 'x', access: 'unknown' }], ['the server could not even note it', { success: true, kept: false, named: false, again: true }],
  ])('%s: still there, said, and sent again later', async (_, answer) => {
    write.mockResolvedValue(answer)
    await signInWithProvider('apple'); await finishApple()
    expect([unsaved().code, appleState.get().unsaved]).toEqual(['c1', true])
    write.mockResolvedValue({ success: true, kept: true, named: false })
    await finishApple()
    expect([write.mock.calls.length, unsaved(), appleState.get().unsaved]).toEqual([2, null, false])
  })
  it('the server could not keep it and has noted that: said until the next time with Apple, not sent again', async () => {
    write.mockResolvedValue({ success: true, kept: false, named: false })
    await signInWithProvider('apple'); await finishApple(); await finishApple()
    expect([write.mock.calls.length, unsaved().code, appleState.get().unsaved]).toEqual([1, '', true])
  })
  it('Apple gave no code: the server hears that there is one it does not have', async () => {
    native.signInWithApple.mockResolvedValue({ idToken: 'apple-token', code: '', name: '', user: 'apple-1' })
    await signInWithProvider('apple'); await finishApple()
    expect(write).toHaveBeenCalledExactlyOnceWith('saveAppleGrant', 'none', null)
  })
  it('Auth refuses the login: nothing came of it, so nothing is kept', async () => {
    auth['/token'] = () => reply({ error_code: 'bad_id_token' }, 400)
    await signInWithProvider('apple')
    expect(unsaved()).toBeNull()
  })
  it.each<[string, () => Response | Promise<Response>]>([['no answer', () => Promise.reject(new TypeError('x'))], ['a 500', () => reply({}, 500)]])('%s to the login: kept, it may have counted', async (_, answer) => {
    auth['/token'] = answer
    await signInWithProvider('apple')
    expect(unsaved().code).toBe('c1')
  })
  it('linking Google in between: still sent, and still said', async () => {
    write.mockResolvedValue({ error: 'x', unsure: true })
    await signInWithProvider('apple'); await finishApple()
    await link('google'); await finishApple()
    expect([write.mock.lastCall?.[1], appleState.get().unsaved]).toEqual(['c1', true])
    write.mockClear().mockResolvedValue({ success: true, kept: true, named: false })
    await finishApple()
    expect([write.mock.calls.length, unsaved(), appleState.get().unsaved]).toEqual([1, null, false])
  })
  it('is never sent as somebody else', async () => {
    write.mockResolvedValue({ error: 'x', unsure: true })
    await signInWithProvider('apple'); await finishApple()
    write.mockClear()
    await session.begin(login('mei')); await finishApple()
    expect([write.mock.calls.length, appleState.get().unsaved]).toEqual([0, false])
  })
})

describe('several people on one phone', () => {
  const as = (user: string, apple: string, code: string) => { auth['/token'] = () => reply(login(user)); native.signInWithApple.mockResolvedValue({ idToken: 't', code, name: '', user: apple }) }
  const codes = () => write.mock.calls.map(call => call[1])
  /** 華 and then 梅 came in with Apple, and the server answered neither */
  beforeEach(async () => {
    write.mockResolvedValue({ error: 'x', unsure: true })
    as('hua', 'apple-1', 'c1'); await signInWithProvider('apple'); await finishApple(); await session.signOut()
    as('mei', 'apple-2', 'c2'); await signInWithProvider('apple'); await finishApple()
    write.mockClear().mockResolvedValue({ success: true, kept: true, named: false })
  })
  it('nobody takes the place of somebody else: each is sent when they are here', async () => {
    await finishApple()
    expect([codes(), unsaved().apple, appleState.get().unsaved]).toEqual([['c2'], 'apple-1', false])
    // However they sign in
    await session.begin(login('hua')); await finishApple()
    expect([codes(), unsaved(), appleState.get().unsaved]).toEqual([['c2', 'c1'], null, false])
  })
  it('noted by the server for one: still said to them, and to nobody else', async () => {
    write.mockResolvedValue({ success: true, kept: false, named: false })
    await finishApple()
    await session.begin(login('hua')); write.mockResolvedValue({ success: true, kept: true, named: false }); await finishApple()
    expect(appleState.get().unsaved).toBe(false)
    await session.begin(login('mei')); await finishApple()
    expect([codes(), appleState.get().unsaved]).toEqual([['c2', 'c1'], true])
  })
  it('the account of one is gone: only theirs goes, also when somebody else is here by then', async () => {
    await forgetApple('hua')
    expect([unsaved().apple, unsaved().earlier]).toEqual(['apple-2', undefined])
    await forgetApple('mei')
    expect(unsaved()).toBeNull()
  })
  it('gone before anything was sent: theirs is known by Apple\'s id', async () => {
    await session.signOut()
    as('lin', 'apple-3', 'c3'); await signInWithProvider('apple')
    await forgetApple('lin')
    expect([unsaved().apple, unsaved().earlier.length]).toEqual(['apple-2', 1])
  })
  it('the same person once more: the newest is what counts, and settles the one before', async () => {
    await session.signOut()
    as('mei', 'apple-2', 'c3'); await signInWithProvider('apple'); await finishApple()
    expect([codes(), unsaved().apple, unsaved().earlier]).toEqual([['c3'], 'apple-1', undefined])
  })
  it('somebody else is here after the first of two: the second is not sent as theirs', async () => {
    write.mockResolvedValue({ error: 'x', unsure: true })
    as('mei', 'apple-3', 'c3'); await link('apple'); await finishApple()
    write.mockReset().mockImplementation(async () => { await session.begin(login('hua')); return { success: true, kept: true, named: false } })
    await finishApple()
    expect([codes(), unsaved().apple, unsaved().earlier[0].apple]).toEqual([['c3'], 'apple-2', 'apple-1'])
  })
  it('the Keychain cannot be read: what is in there for others stays, and the new one joins it later', async () => {
    const before = kept.get('apple-unsaved')
    native.read.mockRejectedValue(new Error('Keychain -25308'))
    write.mockResolvedValue({ error: 'x', unsure: true })
    await session.signOut()
    as('lin', 'apple-3', 'c3'); await signInWithProvider('apple'); await finishApple()
    expect([kept.get('apple-unsaved'), codes(), appleState.get().unsaved]).toEqual([before, ['c3'], true])
    native.read.mockImplementation(async ({ key }) => ({ value: kept.get(key) }))
    await finishApple()
    expect([unsaved(), ...unsaved().earlier].map(one => [one.of, one.code])).toEqual([['lin', 'c3'], ['mei', 'c2'], ['hua', 'c1']])
  })
  it('the Keychain cannot be read while an account goes: only theirs goes, once it can', async () => {
    native.read.mockRejectedValueOnce(new Error('Keychain -25308'))
    await forgetApple('mei')
    expect(unsaved().apple).toBe('apple-2')
    await session.signOut(); await forgetApple('nobody')
    expect([unsaved().apple, unsaved().earlier]).toEqual(['apple-1', undefined])
  })
  it('as an earlier version kept it, and damaged: read, and nothing to send', async () => {
    kept.set('apple-unsaved', JSON.stringify({ of: 'mei', apple: 'apple-2', code: 'c9', name: '' })); await finishApple()
    kept.set('apple-unsaved', '{'); await finishApple()
    expect([codes(), appleState.get().unsaved]).toEqual([['c9'], false])
  })
})

describe('linking', () => {
  beforeEach(async () => { await session.begin(login('hua', 'old')); ask.mockClear() })
  it('goes to the account that is signed in, which gets the new login', async () => {
    const token = await session.token()
    auth['/token'] = () => reply(login('hua', 'new'))
    expect(await link('apple')).toEqual({ linked: true, text: null })
    const [path, init] = ask.mock.calls[0]
    expect([path, init.headers, JSON.parse(String(init.body)).link_identity]).toEqual(['/token?grant_type=id_token', { authorization: `Bearer ${token}` }, true])
    expect(session.id()).toBe('new')
    await finishApple()
    expect(write).toHaveBeenCalledWith('saveAppleGrant', 'c1', '王小明')
  })
  it('the window was closed: nothing is said, sent or changed', async () => {
    native.signInWithApple.mockRejectedValue({ code: 'CANCELLED' })
    expect([await link('apple'), ask.mock.calls.length, session.id()]).toEqual([{ linked: false, text: null }, 0, 'old'])
  })
  it('no connection: says so and opens nothing', async () => {
    phone.onLine = false
    expect((await link('google')).text).toContain('沒有網路')
    expect(native.signInWithGoogle).not.toHaveBeenCalled()
  })
  it('it belongs to another account: says so, nothing is merged', async () => {
    auth['/token'] = () => reply({ error_code: 'identity_already_exists' }, 422)
    expect(await link('apple')).toEqual({ linked: false, text: expect.stringContaining('已經用在另一個') })
    expect(session.id()).toBe('old')
  })
  describe('Apple, and it did not come to that', () => {
    const MISSED = { success: true, kept: false, named: false }, FOREIGN = { ...MISSED, foreign: true }
    const taken = () => reply({ error_code: 'identity_already_exists' }, 422)
    it.each<[string, () => Response]>([
      ['it belongs to another account', taken], ['refused', () => reply({ error_code: 'bad_id_token' }, 400)], ['the login has ended', () => reply({ error_code: 'session_not_found' }, 403)], ['Auth answers with somebody else', () => reply(login('mei'))],
    ])('%s: nothing is sent or asked for, also later', async (_, answer) => {
      auth['/token'] = answer
      write.mockResolvedValue(MISSED)
      expect((await link('apple')).linked).toBe(false)
      expect(unsaved()).toBeNull()
      await finishApple()
      expect([write.mock.calls.length, appleState.get()]).toEqual([0, { naming: false, unsaved: false }])
    })
    it.each<[string, () => void]>([
      ['no answer', () => { auth['/token'] = () => Promise.reject(new TypeError('x')) }],
      ['a 500', () => { auth['/token'] = () => reply({}, 500) }],
      ['whose it is cannot be read', () => { auth['/token'] = taken; auth['/user'] = () => reply({}, 500) }],
    ])('%s: stays until the server says whose it is', async (_, fail) => {
      fail()
      await link('apple')
      write.mockResolvedValue({ error: 'x', unsure: true }); await finishApple()
      expect([unsaved().code, appleState.get().unsaved]).toEqual(['c1', true])
      write.mockResolvedValue(FOREIGN); await finishApple(); await finishApple()
      expect([write.mock.calls.length, unsaved(), appleState.get().unsaved]).toEqual([2, null, false])
    })
    it('an earlier try without an answer is not forgotten with it', async () => {
      auth['/token'] = () => reply({}, 500); await link('apple')
      native.signInWithApple.mockResolvedValue({ idToken: 't', code: 'c2', name: '', user: 'apple-1' })
      auth['/token'] = () => reply({ error_code: 'bad_id_token' }, 400); await link('apple')
      expect(unsaved()).toEqual({ of: 'hua', apple: 'apple-1', code: 'c1', name: '王小明' })
    })
    it('back in the app before Auth has answered: not sent yet, or it would pass for somebody else\'s', async () => {
      auth['/token'] = async () => {
        write.mockResolvedValue(FOREIGN); await finishApple()
        expect([write.mock.calls.length, unsaved().code, appleState.get().unsaved]).toEqual([0, 'c1', false])
        write.mockResolvedValue({ success: true, kept: true, named: false })
        return reply(login('hua', 'new'))
      }
      expect((await link('apple')).linked).toBe(true)
      await finishApple()
      expect([write.mock.calls.length, unsaved()]).toEqual([1, null])
    })
  })
  it('it belongs to this one already, from a try without an answer: fine', async () => {
    auth['/token'] = () => reply({ error_code: 'identity_already_exists' }, 422)
    auth['/user'] = () => reply({ identities: [{ provider: 'google' }, { provider: 'apple' }] })
    expect(await link('apple')).toEqual({ linked: true, text: null })
  })
  it.each<[string, () => Response | Promise<Response>]>([['no answer', () => Promise.reject(new TypeError('x'))], ['a 500', () => reply({}, 500)], ['half an answer', () => reply({})]])('%s: neither done nor failed', async (_, answer) => {
    auth['/token'] = answer
    expect((await link('apple')).text).toContain('不確定有沒有連結')
    expect(session.id()).toBe('old')
  })
  it('switched off: not linked', async () => {
    auth['/token'] = () => reply({ error_code: 'manual_linking_disabled' }, 404)
    expect((await link('apple')).text).toContain('沒有連結 Apple')
  })
  it('signed out while the window was open: nothing is sent', async () => {
    native.signInWithApple.mockImplementation(async () => { await session.signOut(); ask.mockClear(); return { idToken: 't', code: 'c', name: '', user: 'u' } })
    expect([await link('apple'), sent('/token').length]).toEqual([{ linked: false, text: null }, 0])
  })
  it('somebody else signed in before the answer: they stay who they are', async () => {
    auth['/token'] = async () => { await session.begin(login('mei', 'mei')); return reply(login('hua', 'late')) }
    expect(await link('apple')).toEqual({ linked: false, text: null })
    expect(session.getState().user).toBe('mei')
  })
  it.each(['apple', 'google'] as const)('Auth answers with somebody else, %s: not linked, and says so', async provider => {
    auth['/token'] = () => reply(login('mei'))
    expect(await link(provider)).toEqual({ linked: false, text: expect.stringContaining('沒有連結') })
    expect([session.id(), session.getState().user]).toEqual(['old', 'hua'])
  })
  it.each([['a 500', () => reply({}, 500)], ['no list', () => reply({})]])('how they sign in cannot be read, %s: not an empty list', async (_, answer) => {
    auth['/user'] = answer
    expect(await waysToSignIn()).toBeNull()
  })
})

describe('stopped using Apple in the settings of the iPhone', () => {
  it.each(['revoked', 'notFound'])('%s: signed out, and told why', async state => {
    await signInWithProvider('apple')
    native.appleState.mockResolvedValue({ state })
    let told = false
    const stop = session.subscribe(() => { told ||= stoppedUsingApple() })
    await checkApple(); stop()
    expect(native.appleState).toHaveBeenCalledWith({ user: 'apple-1' })
    expect([session.id(), told, stoppedUsingApple()]).toEqual([null, true, false])
  })
  it.each([['authorized', async () => ({ state: 'authorized' })], ['unknown', async () => ({ state: 'unknown' })], ['Apple cannot say', () => Promise.reject(new Error('x'))]])('%s: nothing happens', async (_, answer) => {
    await signInWithProvider('apple')
    native.appleState.mockImplementation(answer)
    await checkApple()
    expect(session.id()).not.toBeNull()
  })
  it('signed in with Google: Apple is not asked', async () => {
    await signInWithProvider('google'); await checkApple()
    expect(native.appleState).not.toHaveBeenCalled()
  })
  it('signed in with Apple and linked Google since: signed out as well', async () => {
    await signInWithProvider('apple')
    expect((await link('google')).linked).toBe(true)
    native.appleState.mockResolvedValue({ state: 'revoked' })
    await checkApple()
    expect([native.appleState.mock.calls, session.id()]).toEqual([[[{ user: 'apple-1' }]], null])
  })
  it('because the account is being deleted, also when that then failed: stays signed in to finish it', async () => {
    await signInWithProvider('apple')
    native.appleState.mockImplementation(async () => { deletion.setTried(true); return { state: 'revoked' } })
    await checkApple(); await checkApple()
    expect(session.id()).not.toBeNull()
  })
})
