import { beforeEach, describe, expect, it, vi } from 'vitest'

// What the pages show and what is remembered of a deletion, with the login and the network as stand-ins.
const { session, network, disk, app } = vi.hoisted(() => ({
  /** Opens the app again: only what is on the disk is left of before */
  app: { open: () => {} },
  disk: new Map<string, string>(),
  session: { user: 'me', answer: 'token' as string | { access: string } },
  network: vi.fn<(url: string, init: RequestInit) => Promise<Response>>(),
}))
vi.mock('@app/boot', async () => {
  const { createKeeping } = await import('../src/keeping')
  const login = { getState: () => ({ phase: 'signedIn' as const, user: session.user }), id: () => 's1', subscribe: () => () => {}, token: async () => session.answer }
  let epoch: string | undefined, doubted = false
  const open = () => createKeeping({
    session: login, forms: () => [], deleting: () => kept.has('deletion'),
    files: { names: async () => [...disk.keys()], read: async name => disk.get(name), write: async (name, value) => { disk.set(name, value) }, erase: async name => { if (name) disk.delete(name); else disk.clear() } },
    epochs: { read: async () => epoch, write: async value => { epoch = value } }, doubt: { get: () => doubted, set: on => { doubted = on } },
  })
  let keeping = open()
  app.open = () => { keeping = open() }
  return { session: login, get keeping() { return keeping } }
})

const kept = new Map<string, string>()
vi.stubGlobal('localStorage', { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value) }, removeItem: (key: string) => { kept.delete(key) } })
vi.stubGlobal('window', { location: { hash: '#/settings' } })
vi.stubGlobal('__SITE__', 'https://site.test')
vi.stubGlobal('fetch', network)

import { keeping } from '../src/boot'
import { deletion } from '../src/deletion'
import { offline } from '../src/offline'
import { appUpdate, checkKept, forgetPages, pageAt, showLatest } from '../src/stand-ins/app-update'
import { siteFetch } from '../src/stand-ins/site-fetch'

const mine = { me: 'me', deleted: false, name: '小美', versions: { name: 1 } }
const answer = (result: object, status = 200) => Response.json({ result }, { status })
async function show() { const found = await appUpdate.check(); showLatest(); return found }
function send(name: string, ...args: unknown[]) {
  const body = new FormData()
  body.set('$name', name)
  body.set('$args', JSON.stringify(args))
  return siteFetch('/api/write', { method: 'POST', body })
}
/** An answer that comes when it is told to */
function later() {
  let come!: (response: Response) => void
  return { answer: new Promise<Response>(done => { come = done }), come }
}

beforeEach(() => { kept.clear(); disk.clear(); app.open(); forgetPages(); session.user = 'me'; session.answer = 'token'; network.mockReset() })

describe('whose data is shown', () => {
  it('that of whoever is signed in', async () => {
    network.mockResolvedValue(answer(mine))
    expect(await show()).toBe('same')
    expect(pageAt('/settings')).toEqual({ settings: mine })
  })
  it.each([['somebody else', { ...mine, me: 'other' }], ['nobody', { ...mine, me: undefined }]])('never that of %s', async (_, data) => {
    network.mockResolvedValue(answer(data))
    expect(await show()).toBe('unknown')
    expect(pageAt('/settings')).toBeUndefined()
  })
})

describe('that deleting the account was asked for', () => {
  it('is remembered from the moment it is sent', async () => {
    network.mockImplementation(async () => { expect(deletion.get()).toBe('sent'); throw new TypeError('no answer') })
    await expect(send('deleteAccount')).rejects.toThrow()
    expect(network).toHaveBeenCalledTimes(1)
    expect(deletion.get()).toBe('sent')
  })
  it.each(['login', 'unknown'])('is not when there was no token to send it with: %s', async access => {
    session.answer = { access }
    await send('deleteAccount')
    expect(network).not.toHaveBeenCalled()
    expect(deletion.get()).toBeNull()
  })
  it('is not for any other write', async () => {
    network.mockResolvedValue(answer({ success: true }))
    await send('updateDisplayName')
    expect(deletion.get()).toBeNull()
  })

  it('is over once the account turns out to be there', async () => {
    deletion.set('sent')
    network.mockResolvedValue(answer(mine))
    await show()
    expect(deletion.get()).toBeNull()
  })
  it.each([['deleted halfway', answer({ me: 'me', deleted: true })], ['no answer', answer({ error: 'x' }, 500)], ['of somebody else', answer({ ...mine, me: 'other' })]])('is not over: %s', async (_, response) => {
    deletion.set('sent')
    network.mockResolvedValue(response)
    await show()
    expect(deletion.get()).toBe('sent')
  })
  it('is not over by what was asked for before it was sent', async () => {
    const before = later()
    network.mockReturnValueOnce(before.answer).mockRejectedValueOnce(new TypeError('no answer'))
    const asked = appUpdate.check()
    await vi.waitFor(() => expect(network).toHaveBeenCalledTimes(1))
    await send('deleteAccount').catch(() => {})
    before.come(answer(mine))
    await asked
    expect(deletion.get()).toBe('sent')
  })
  it.each(['before', 'after'])('is not over by what was asked for while it was sent, and came %s its answer', async order => {
    const sending = later(), during = later()
    network.mockReturnValueOnce(sending.answer).mockReturnValueOnce(during.answer)
    const sent = send('deleteAccount')
    await vi.waitFor(() => expect(network).toHaveBeenCalledTimes(1))
    const asked = appUpdate.check()
    await vi.waitFor(() => expect(network).toHaveBeenCalledTimes(2))
    const end = async () => { sending.come(new Response(null, { status: 500 })); await sent }
    if (order === 'after') await end()
    during.come(answer(mine))
    await asked
    expect(deletion.get()).toBe('sent')
    if (order === 'before') await end()
  })
})

describe('what is kept for without a connection', () => {
  const A = '11111111-0000-4000-8000-000000000001', B = '11111111-0000-4000-8000-000000000002'
  const list = { me: 'me', hiddenMark: 'm1', pending: 0, trips: [{ id: A }, { id: B }] }
  const ledger = (id: string) => ({ me: 'me', hiddenMark: 'm1', trip: { id }, members: [], expenses: [], settlement: null })
  const site = (url: string) => answer(url.endsWith('/trips') ? list : ledger(url.split('/').at(-1)!))
  const go = async (path: string) => { window.location.hash = `#${path}`; await show() }
  const names = () => [...disk.keys()].sort()
  beforeEach(async () => {
    network.mockImplementation(async url => site(url))
    for (const path of [`/trips/${A}`, `/trips/${B}`, '/trips']) await go(path)
    await vi.waitFor(() => expect(names()).toEqual([A, B, 'trips']))
    network.mockClear()
    return () => { window.location.hash = '#/settings' }
  })

  it.each<[string, unknown[], string[]]>([['createSettlement', [{ tripId: A }], [B, 'trips']], ['blockMember', ['r', A, 'x'], []], ['deleteAccount', [], []], ['wasRecorded', ['r'], [A, B, 'trips']]])('is gone before this is sent, and stays gone without an answer: %s', async (name, args, left) => {
    network.mockImplementation(async () => { expect(names()).toEqual(left); throw new TypeError('no answer') })
    await expect(send(name, ...args)).rejects.toThrow('no answer')
    expect(names()).toEqual(left)
  })
  const offlineAgain = async () => { app.open(); return Promise.all(['/trips', `/trips/${A}`, `/trips/${A}/balance`, `/trips/${B}`].map(async path => (await keeping.open(path)) !== null)) }
  it.each<[string, () => Response | Promise<Response>]>([
    ['no answer in time', () => Promise.reject(new DOMException('Given up', 'AbortError'))], ['a broken answer', () => answer({ success: true }, 502)],
    ['half an answer', () => new Response('{"result":')], ['the server cannot tell', () => answer({ error: 'x', unsure: true })],
  ])('sent, then %s: what the server says right after may be from before, and is not there without a connection', async (_, reply) => {
    await go(`/trips/${A}`)
    network.mockImplementation(async (url, init) => (init.method === 'POST' ? reply() : site(url)))
    await send('createSettlement', { requestId: 'r1', tripId: A }).catch(() => {})
    for (const path of [`/trips/${A}`, '/trips', `/trips/${B}`]) await go(path)
    await vi.waitFor(() => expect(names()).toEqual([B, 'trips']))
    expect(await offlineAgain()).toEqual([true, false, false, true])
  })
  it('once the server says that it was recorded, what it says from then on is', async () => {
    network.mockRejectedValueOnce(new TypeError('no answer'))
    await send('createSettlement', { requestId: 'r1', tripId: A }).catch(() => {})
    network.mockImplementation(async (url, init) => (init.method === 'POST' ? answer({ recorded: true }) : site(url)))
    expect(await (await send('wasRecorded', 'r1')).json()).toEqual({ result: { recorded: true } })
    await go(`/trips/${A}`)
    await vi.waitFor(() => expect(names()).toEqual([A, B, 'trips']))
    expect(await offlineAgain()).toEqual([true, true, true, true])
  })
  it('a ledger that the server does not find goes', async () => {
    network.mockResolvedValue(answer({ error: 'gone' }, 404))
    await go(`/trips/${A}`)
    await vi.waitFor(() => expect(names()).toEqual([B, 'trips']))
  })
  it('the list is asked for when a ledger is open, and the ledger is not touched', async () => {
    await go(`/trips/${A}`)
    network.mockClear()
    network.mockResolvedValue(answer({ ...list, trips: [{ id: A }] }))
    await checkKept()
    expect(network.mock.calls.map(([url]) => url)).toEqual(['https://site.test/api/app/trips'])
    expect(names()).toEqual([A, 'trips'])
    expect(pageAt(`/trips/${A}`)).toEqual({ ledger: ledger(A) })
  })
  it('while it is on the page nothing that somebody pressed is sent, and that is what they hear', async () => {
    const leave = offline.enter()
    network.mockResolvedValue(answer({ success: true }))
    for (const name of ['createSettlement', 'wasRecorded', 'originalText', 'deleteAccount']) expect(await (await send(name, { tripId: A })).json()).toEqual({ result: { error: expect.stringContaining('沒有存'), access: 'unknown' } })
    expect(network).not.toHaveBeenCalled()
    expect(names()).toEqual([A, B, 'trips'])
    for (const name of ['saveDevice', 'forgetDevice', 'saveAppleGrant']) await send(name)
    expect(network).toHaveBeenCalledTimes(3)
    leave()
    await send('createSettlement', { tripId: A })
    expect(network).toHaveBeenCalledTimes(4)
  })
})
