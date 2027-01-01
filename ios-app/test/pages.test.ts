import { beforeEach, describe, expect, it, vi } from 'vitest'

// What the pages show and what is remembered of a deletion, with the login and the network as stand-ins.
const { session, network } = vi.hoisted(() => ({
  session: { user: 'me', answer: 'token' as string | { access: string } },
  network: vi.fn<(url: string, init: RequestInit) => Promise<Response>>(),
}))
vi.mock('@app/boot', () => ({ session: { getState: () => ({ phase: 'signedIn', user: session.user }), id: () => 's1', token: async () => session.answer } }))

const kept = new Map<string, string>()
vi.stubGlobal('localStorage', { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value) }, removeItem: (key: string) => { kept.delete(key) } })
vi.stubGlobal('window', { location: { hash: '#/settings' } })
vi.stubGlobal('__SITE__', 'https://site.test')
vi.stubGlobal('fetch', network)

import { deletion } from '../src/deletion'
import { appUpdate, forgetPages, pageAt, showLatest } from '../src/stand-ins/app-update'
import { siteFetch } from '../src/stand-ins/site-fetch'

const mine = { me: 'me', deleted: false, name: '小美', versions: { name: 1 } }
const answer = (result: object, status = 200) => Response.json({ result }, { status })
async function show() { const found = await appUpdate.check(); showLatest(); return found }
function send(name: string) {
  const body = new FormData()
  body.set('$name', name)
  return siteFetch('/api/write', { method: 'POST', body })
}
/** An answer that comes when it is told to */
function later() {
  let come!: (response: Response) => void
  return { answer: new Promise<Response>(done => { come = done }), come }
}

beforeEach(() => { kept.clear(); forgetPages(); session.user = 'me'; session.answer = 'token'; network.mockReset() })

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
