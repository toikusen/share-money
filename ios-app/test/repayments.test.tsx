import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// A repayment without an answer, with everything from the ledger page to what is kept as it is. Only the login, the phone and the network are stand-ins.
const { network, disk, effects, app } = vi.hoisted(() => ({
  network: vi.fn<(url: string, init: RequestInit) => Promise<Response>>(),
  disk: new Map<string, string>(),
  effects: [] as (() => void)[],
  /** Opens the app again: only the files and the storage are left of before */
  app: { open: () => {} },
}))
// Nothing is mounted in here, so what would run then is run by `show`.
vi.mock('react', async load => ({ ...await load<typeof import('react')>(), useEffect: (effect: () => void) => { effects.push(effect) } }))
vi.mock('@/components/expenses/ExpenseList', () => ({ ExpenseList: () => null }))
vi.mock('@/components/expenses/AddExpenseModal', () => ({ AddExpenseModal: () => null }))
vi.mock('@/lib/site-fetch', () => import('../src/stand-ins/site-fetch'))
vi.mock('@app/boot', async () => {
  const { createKeeping } = await import('../src/keeping')
  const session = { getState: () => ({ phase: 'signedIn' as const, user: 'me' }), id: () => 's1', subscribe: () => () => {}, token: async () => 'token' }
  let epoch: string | undefined, doubted = false
  const open = () => createKeeping({
    session, deleting: () => false, forms: () => Object.entries(localStorage as unknown as Record<string, string>),
    files: { names: async () => [...disk.keys()], read: async name => disk.get(name), write: async (name, value) => { disk.set(name, value) }, erase: async name => { if (name) disk.delete(name); else disk.clear() } },
    epochs: { read: async () => epoch, write: async value => { epoch = value } }, doubt: { get: () => doubted, set: on => { doubted = on } },
  })
  let keeping = open()
  app.open = () => { keeping = open() }
  return { session, get keeping() { return keeping } }
})

const ID = '11111111-0000-4000-8000-000000000001', OTHER = '11111111-0000-4000-8000-000000000002'
const KEY = `sent:settlement:me:${ID}:me:mei`, FORM = JSON.stringify({ id: 'r1', sent: { amount: 500 } })
/** As in a browser: only what is stored can be listed */
const storage = Object.defineProperties({} as Record<string, string>, {
  getItem: { value: (key: string) => storage[key] ?? null }, setItem: { value: (key: string, value: string) => { storage[key] = value } }, removeItem: { value: (key: string) => { delete storage[key] } },
})
vi.stubGlobal('localStorage', storage)
vi.stubGlobal('sessionStorage', storage)
vi.stubGlobal('window', { location: { hash: `#/trips/${ID}` } })
vi.stubGlobal('__SITE__', 'https://site.test')
vi.stubGlobal('fetch', network)

import type { AppLedger } from '@/lib/app-ledger'
import { write } from '@/lib/write'
import { Ledger } from '../src/Ledger'
import { appUpdate, forgetPages } from '../src/stand-ins/app-update'

/** Paid off: nothing is left to pay, so there is no button that would ask. */
const ledger = { me: 'me', hiddenMark: 'm1', trip: { id: ID, name: '東京', type: 'travel' }, members: [], expenses: [], rateMissing: false, settlement: null } as unknown as AppLedger
/** What was sent, by name and arguments. Reading a page is not in it. */
let sent: [string, unknown[]][]
/** What the server says to `wasRecorded`; null = no answer */
let recorded: object | null
const settled = () => new Promise(done => setTimeout(done, 20))
const show = async (readOnly = false) => { effects.length = 0; renderToStaticMarkup(<Ledger data={ledger} readOnly={readOnly} />); effects.forEach(effect => effect()); await settled() }
const read = async () => { await appUpdate.check(); await settled() }

beforeEach(async () => {
  disk.clear(); sent = []; recorded = { recorded: true }
  for (const key of Object.keys(storage)) delete storage[key]
  app.open(); forgetPages()
  network.mockReset().mockImplementation(async (_, { body }) => {
    if (!(body instanceof FormData)) return Response.json({ result: ledger })
    const name = String(body.get('$name'))
    sent.push([name, JSON.parse(String(body.get('$args')))])
    if (name !== 'wasRecorded' || !recorded) throw new TypeError('no answer')
    return Response.json({ result: recorded })
  })
})

/** Paid off at once; the server has it, and its answer never came. The app is opened again. */
async function paidWithoutAnswer() {
  storage[KEY] = FORM
  await write('createSettlement', { requestId: 'r1', tripId: ID } as never)
  app.open()
  sent = []
  await read()
  expect(disk.has(ID)).toBe(false)
}

describe('a repayment that paid everything off, without an answer', () => {
  it('is asked about once when its ledger is opened again, and kept the next time it is read', async () => {
    await paidWithoutAnswer()
    await show()
    expect(sent).toEqual([['wasRecorded', ['r1']]])
    expect(storage).toEqual({})
    expect(disk.has(ID)).toBe(false)
    await read()
    expect(disk.has(ID)).toBe(true)
    await show()
    expect(sent).toHaveLength(1)
  })
  it.each<[string, object | null]>([['not recorded yet', { recorded: false }], ['no answer', null], ['it cannot be told', { error: 'x', access: 'unknown' }]])('stays as it is, and is not kept: %s', async (_, reply) => {
    await paidWithoutAnswer()
    recorded = reply
    await show(); await read()
    expect(sent).toEqual([['wasRecorded', ['r1']]])
    expect(storage).toEqual({ [KEY]: FORM })
    expect(disk.has(ID)).toBe(false)
  })
  it('is not asked about on the page without a connection', async () => {
    await paidWithoutAnswer()
    await show(true)
    expect(sent).toEqual([])
    expect(storage).toEqual({ [KEY]: FORM })
  })
  it('only those of this person and this ledger, each of them', async () => {
    const mom = `sent:settlement:me:${ID}:mom:me`
    Object.assign(storage, { [KEY]: FORM, [mom]: JSON.stringify({ id: 'r2', sent: {} }), [`sent:settlement:other:${ID}:other:mei`]: FORM, [`sent:settlement:me:${OTHER}:me:mei`]: FORM, [`sent:expense:me:${ID}`]: FORM, 'kept-doubt': '1' })
    await show()
    expect(sent).toEqual([['wasRecorded', ['r1']], ['wasRecorded', ['r2']]])
    expect(Object.keys(storage)).toHaveLength(4)
    expect(storage).not.toHaveProperty([mom])
  })
})
