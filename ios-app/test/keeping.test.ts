import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createKeeping } from '../src/keeping'
import type { State } from '../src/session'

const A = '11111111-0000-4000-8000-000000000001', B = '11111111-0000-4000-8000-000000000002'
const DAY = 24 * 60 * 60_000
const disk = new Map<string, string>()
let keychain: string | undefined, doubted: boolean, locked: boolean, stuck: { erase: boolean; epoch: boolean }, clock: number, deleting: boolean
let state: State, login: string | null, follow: (() => void)[]
/** What lib/submission.ts has in the storage; null = it cannot be read */
let forms: Map<string, string> | null
/** Runs in the middle of reading a file */
let whileReading: ((name: string) => void) | null
const files = {
  names: async () => { if (locked) throw new Error('locked'); return [...disk.keys()] },
  read: async (name: string) => { if (locked) throw new Error('locked'); const value = disk.get(name); await Promise.resolve(); whileReading?.(name); return value },
  write: vi.fn(async (name: string, value: string) => { if (locked) throw new Error('not written'); disk.set(name, value) }),
  erase: vi.fn(async (name?: string) => { if (stuck.erase) throw new Error('not erased'); if (name) disk.delete(name); else disk.clear() }),
}
const session = { getState: () => state, id: () => login, subscribe: (listener: () => void) => { follow.push(listener); return () => {} } }
const be = (phase: State['phase'], user: string | null) => { state = { phase, user }; login = phase === 'signedIn' ? `login of ${user}` : null; follow.forEach(listener => listener()) }
/** The app is opened: nothing but the disk, the Keychain and localStorage is left of before. */
function start(user = 'me') {
  follow = []; state = { phase: 'signedIn', user }; login = `login of ${user}`
  return createKeeping({
    files, session, deleting: () => deleting, now: () => clock, forms: () => { if (!forms) throw new Error('storage'); return [...forms] },
    epochs: { read: async () => { if (locked) throw new Error('Keychain'); return keychain }, write: async value => { if (stuck.epoch) throw new Error('Keychain'); keychain = value } },
    doubt: { get: () => doubted, set: on => { doubted = on } },
  })
}
type App = ReturnType<typeof start>
const list = (ids = [A, B], over = {}) => ({ me: 'me', hiddenMark: 'm1', pending: 0, name: null, trips: ids.map(id => ({ id, name: '舊名字' })), ...over })
const ledger = (id: string, over = {}) => ({ me: 'me', hiddenMark: 'm1', trip: { id, name: '舊名字' }, members: [], expenses: [], settlement: null, ...over })
const get = (app: App, source: string, result: object) => app.answered(source, result as Record<string, unknown>, app.asks())
const at = (id: string) => `/trips/${id}`
async function filled(app = start()) {
  await get(app, '/trips', list()); await get(app, at(A), ledger(A)); await get(app, at(B), ledger(B))
  return app
}
const seen = async (app: App) => (await Promise.all(['/trips', at(A), at(B)].map(path => app.open(path)))).map(found => (found === 'locked' ? 'locked' : found !== null))
const NONE = [false, false, false], ALL = [true, true, true]

beforeEach(() => {
  disk.clear(); vi.clearAllMocks()
  keychain = undefined; doubted = locked = deleting = false; stuck = { erase: false, epoch: false }; clock = Date.parse('2026-12-31T13:05:00Z'); whileReading = null; forms = new Map()
})

describe('what was there the last time', () => {
  it('is there after the app was ended, with the time it was asked for, also as the settlement', async () => {
    const app = start(), ticket = app.asks()
    await get(app, '/trips', list())
    clock += 9_000
    await app.answered(at(A), ledger(A), ticket)
    const again = start()
    expect(await again.open(`${at(A)}/balance`)).toEqual({ page: { ledger: ledger(A) }, at: clock - 9_000 })
    expect(await again.open('/trips')).toMatchObject({ page: { trips: { me: 'me' } } })
  })
  it('only of the list and the ledgers', async () => {
    const app = await filled()
    for (const path of ['/settings', '/review', '/trips/new', `${at(A)}/members`, `${at(A)}/activity`, `${at(A)}/settings`, '/join/x']) {
      await get(app, path, { ...ledger(A), ...list() })
      expect(await app.open(path)).toBeNull()
    }
    expect([...disk.keys()].sort()).toEqual([A, B, 'trips'])
  })
  it('of the ten ledgers that were opened last', async () => {
    const app = start(), ids = Array.from({ length: 12 }, (_, i) => `22222222-0000-4000-8000-0000000000${10 + i}`)
    await get(app, '/trips', list(ids))
    for (const id of [...ids, ids[2]]) { clock++; await get(app, at(id), ledger(id)) }
    expect([...disk.keys()].sort()).toEqual([...ids.slice(2), 'trips'])
  })
})

describe('it is shown only when all of it is true', () => {
  const change = (name: string, over: object) => disk.set(name, JSON.stringify({ ...JSON.parse(disk.get(name)!), ...over }))
  it('the phone is not locked; that is not the same as nothing', async () => {
    await filled(); locked = true
    const app = start()
    expect(await seen(app)).toEqual(['locked', 'locked', 'locked'])
    locked = false
    expect(await seen(app)).toEqual(ALL)
    locked = true
    expect(await app.open(at(A))).toBe('locked')
  })
  it('it is of whoever is signed in', async () => {
    await filled()
    expect(await seen(start('other'))).toEqual(NONE)
  })
  it.each<[string, (app: App) => void]>([
    ['somebody else signed in', () => be('signedIn', 'other')],
    ['somebody else is signed in, and nobody was told yet', () => { state = { phase: 'signedIn', user: 'other' } }],
    ['they signed out, which is not through yet', () => { login = null }],
    ['the login ended', () => be('expired', 'me')],
    ['something was sent that changes it', app => { void app.begins('createSettlement', [{ tripId: A }]) }],
    ['the epoch changed', app => { void app.begins('blockMember', []) }],
    ['it got too old', () => { clock += 8 * DAY }],
  ])('still when the file has been read: %s', async (_, happens) => {
    const app = await filled()
    // The last one that is read: nothing is looked at again after it
    whileReading = name => { if (name === A) { whileReading = null; happens(app) } }
    expect(await app.open(at(A))).toBeNull()
  })
  it('it had begun to go before it was asked for', async () => {
    const app = await filled()
    void app.begins('createSettlement', [{ tripId: A }])
    expect(await app.open(at(A))).toBeNull()
  })
  it.each([A, 'trips'])('its mark is the one that the server said last, also while the app is open: %s', async name => {
    const app = await filled()
    change(name, { mark: 'm0' })
    expect(await app.open(at(A))).toBeNull()
  })
  it('the epoch is that in the Keychain', async () => {
    await filled(); keychain = 'another'
    expect(await seen(start())).toEqual(NONE)
    expect(disk.size).toBe(0)
  })
  it('not older than seven days, and not from the future', async () => {
    const app = await filled()
    clock += 7 * DAY
    expect(await seen(app)).toEqual(ALL)
    clock += 1
    expect(await seen(app)).toEqual(NONE)
    clock -= 7 * DAY + 2
    expect(await seen(app)).toEqual(NONE)
    clock += 8 * DAY
    expect(await start().any()).toBe(false)
    expect(disk.size).toBe(0)
  })
  it.each<[string, () => void]>([
    ['another version', () => change(A, { v: 2 })], ['no version', () => change(A, { v: undefined })], ['not JSON', () => disk.set(A, '{')],
    ['half a page', () => change(A, { result: { me: 'me' } })], ['no mark', () => change(A, { mark: undefined })], ['no time', () => change(A, { at: undefined })],
    ['not in the list', () => change('trips', { result: list([B]) })], ['the list is gone', () => disk.delete('trips')],
    ['the list is half', () => change('trips', { result: { me: 'me' } })], ['another mark than the list', () => change(A, { mark: 'm0' })],
  ])('%s', async (_, damage) => {
    await filled(); damage()
    expect(await start().open(at(A))).toBeNull()
  })
})

const WIPES = ['deleteAccount', 'blockMember', 'unblockMember', 'showMember', 'showReported', 'sendReport', 'confirmSettlement', 'rejectSettlement', 'createTrip', 'deleteTrip', 'updateTripInfo',
  'updateExchangeRate', 'mergeOfflineMember', 'unbindMember', 'joinTrip', 'claimMember', 'updateDisplayName', 'removeOfflineMember', 'something that is added later']
describe('before something is sent', () => {
  it.each(WIPES)('all of it is gone: %s', async name => {
    const app = await filled()
    await app.begins(name, ['x', A])
    expect(disk.size).toBe(0)
    expect(await seen(start())).toEqual(NONE)
  })
  it.each<[string, unknown[]]>([['createExpense', [{ tripId: A }]], ['updateExpense', [{ tripId: A }]], ['createSettlement', [{ tripId: A.toUpperCase() }]], ['deleteExpense', ['e1', A, 1]]])('that ledger is gone, and no other: %s', async (name, args) => {
    const app = await filled()
    await app.begins(name, args)
    expect([...disk.keys()].sort()).toEqual([B, 'trips'])
    expect(await seen(start())).toEqual([true, false, true])
  })
  it.each(['createExpense', 'deleteExpense'])('all of it when it does not say which ledger: %s', async name => {
    const app = await filled()
    await app.begins(name, [{ tripId: '../x' }, null])
    expect(disk.size).toBe(0)
  })
  it.each(['saveDevice', 'forgetDevice', 'saveAppleGrant', 'wasRecorded', 'previewMemberMerge', 'originalText'])('nothing goes: %s', async name => {
    const app = await filled()
    await app.begins(name, [A])
    expect(await seen(app)).toEqual(ALL)
  })
  it('it does not wait for a phone that does not answer, but shows nothing any more', async () => {
    vi.useFakeTimers()
    const app = await filled()
    files.erase.mockImplementationOnce(() => new Promise(() => {}))
    const sent = vi.fn()
    void app.begins('createSettlement', [{ tripId: A }]).then(sent)
    await vi.advanceTimersByTimeAsync(2_900)
    expect(sent).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(200)
    expect(sent).toHaveBeenCalled()
    vi.useRealTimers()
    expect(await start().open(at(A))).toBeNull()
  })
})

describe('whoever leaves takes it along', () => {
  it.each<[string, State['phase'], string | null]>([['signed out', 'signedOut', null], ['the login ended', 'expired', 'me'], ['somebody else signed in', 'signedIn', 'other']])('%s', async (_, phase, user) => {
    await filled()
    const before = keychain
    be(phase, user)
    await vi.waitFor(() => expect(doubted).toBe(false))
    expect(disk.size).toBe(0)
    expect(keychain).not.toBe(before)
    expect(await seen(start())).toEqual(NONE)
  })
  it('says at once that what was found does not count any more', async () => {
    const app = await filled(), told = vi.fn(), before = app.changes()
    app.subscribe(told)
    be('signedOut', null)
    expect(told).toHaveBeenCalled()
    expect(app.changes()).not.toBe(before)
  })
})

describe('it cannot be erased', () => {
  it.each(['blockMember', 'createSettlement'])('and is not seen all the same, also after the app was ended: %s', async name => {
    const app = await filled()
    stuck.erase = true
    await app.begins(name, [{ tripId: A }])
    expect(disk.has(A)).toBe(true)
    expect(await app.open(at(A))).toBeNull()
    expect(await seen(start())).toEqual(NONE)
  })
  it('nor the epoch changed: nothing is shown until one of them worked', async () => {
    const app = await filled()
    stuck = { erase: true, epoch: true }
    be('signedOut', null)
    await app.any()
    expect(await seen(start())).toEqual(NONE)
    stuck = { erase: false, epoch: false }
    expect(await seen(start())).toEqual(NONE)
    expect(disk.size).toBe(0)
  })
  it('the app is ended before it was', async () => {
    const app = await filled()
    files.erase.mockImplementationOnce(() => new Promise(() => {}))
    void app.begins('createSettlement', [{ tripId: A }])
    expect(await seen(start())).toEqual(NONE)
  })
})

describe('an answer with another mark', () => {
  it.each<[string, string, object]>([['the list', '/trips', list([A, B], { hiddenMark: 'm2' })], ['a ledger', at(A), ledger(A, { hiddenMark: 'm2' })]])('%s: everything from before goes, then this one is kept', async (_, source, result) => {
    const app = await filled(), before = keychain
    await get(app, source, result)
    expect([...disk.keys()]).toEqual([source === '/trips' ? 'trips' : A])
    expect(keychain).not.toBe(before)
    expect(JSON.parse([...disk.values()][0])).toMatchObject({ mark: 'm2', epoch: keychain })
    expect(await app.open(at(B))).toBeNull()
  })
  it('after the app was ended, and when erasing fails', async () => {
    await filled()
    const app = start()
    stuck.erase = true
    await get(app, at(A), ledger(A, { hiddenMark: 'm2' }))
    expect(await seen(app)).toEqual(NONE)
    expect(await seen(start())).toEqual(NONE)
  })
  it('of something that is not kept because of a write: the rest goes as well', async () => {
    const app = await filled(), ticket = app.asks()
    const ends = await app.begins('createExpense', [{ tripId: A }])
    await app.answered(at(B), ledger(B, { hiddenMark: 'm2' }), ticket)
    ends({ success: true })
    expect(disk.size).toBe(0)
  })
  it('that was asked for earlier and comes late is not kept, and nothing from before it either', async () => {
    const app = await filled(), early = app.asks()
    await get(app, '/trips', list([A, B], { hiddenMark: 'm2' }))
    await app.answered(at(A), ledger(A), early)
    expect([...disk.values()].join()).not.toContain('"mark":"m1"')
    expect(await app.open(at(A))).toBeNull()
  })
  it('that comes late, when nothing was there before either of them', async () => {
    const app = start(), early = app.asks()
    await get(app, '/trips', list([A, B], { hiddenMark: 'm2' }))
    await app.answered(at(A), ledger(A), early)
    expect(disk.size).toBe(0)
  })
  it('there is none, and nothing was there before', async () => {
    await get(start(), at(A), ledger(A, { hiddenMark: undefined }))
    expect(disk.size).toBe(0)
  })
  it('there is none, as from an older website: nothing is kept or shown', async () => {
    const app = await filled()
    await get(app, at(A), ledger(A, { hiddenMark: undefined }))
    expect(disk.size).toBe(0)
    expect(await seen(app)).toEqual(NONE)
  })
})

describe('an answer that comes late', () => {
  it('never takes the place of a newer one', async () => {
    const app = await filled(), early = app.asks()
    await get(app, at(A), ledger(A, { note: 'new' }))
    await app.answered(at(A), ledger(A, { note: 'old' }), early)
    expect(disk.get(A)).toContain('new')
    await app.gone(at(A), early)
    expect(disk.has(A)).toBe(true)
  })
  it.each(['blockMember', 'createExpense'])('from before or during a write is not kept: %s', async name => {
    const app = await filled(), before = app.asks()
    const ends = await app.begins(name, [{ tripId: A }])
    const during = app.asks()
    await app.answered(at(A), ledger(A), during)
    expect(disk.has(A)).toBe(false)
    await app.answered(at(A), ledger(A), before)
    ends({ success: true })
    await app.answered(at(A), ledger(A), during)
    await app.answered(at(A), ledger(A), before)
    expect(disk.has(A)).toBe(false)
    await get(app, at(A), ledger(A))
    expect(disk.has(A)).toBe(true)
  })
  it.each<[string, string, object]>([['a ledger', at(A), ledger(A)], ['the list', '/trips', list()]])('two on their way, and the server saw the later one first: %s from before something was hidden is not kept', async (_, source, old) => {
    const app = start(), first = app.asks(), second = app.asks()
    await app.answered('/trips', list([A, B], { hiddenMark: 'm2' }), first)
    await app.answered(source, old as Record<string, unknown>, second)
    expect(disk.size).toBe(0)
    await get(app, '/trips', list([A, B], { hiddenMark: 'm2' })); await get(app, at(A), ledger(A, { hiddenMark: 'm2' }))
    expect(await seen(app)).toEqual([true, true, false])
  })
  it('from somebody who left is not kept for whoever came', async () => {
    const app = await filled(), ticket = app.asks()
    be('signedIn', 'other')
    await app.answered(at(A), ledger(A), ticket)
    be('signedIn', 'me')
    await app.answered(at(A), ledger(A), ticket)
    await app.any()
    expect(disk.size).toBe(0)
  })
  it('nothing is kept while nobody knows whether the account was deleted', async () => {
    const app = start()
    deleting = true
    await get(app, '/trips', list())
    expect(disk.size).toBe(0)
  })
})

describe('nobody knows whether it was recorded', () => {
  const sent = { requestId: 'r1', tripId: A }
  /** Sent and not answered; then the server is asked and may still say what was there before. */
  async function unanswered(name = 'createSettlement', args: unknown[] = [sent], reply: object | null = null) {
    const app = await filled()
    ;(await app.begins(name, args))(reply)
    await get(app, '/trips', list()); await get(app, at(A), ledger(A)); await get(app, at(B), ledger(B))
    return app
  }
  it.each<[string, object | null]>([['no answer', null], ['unsure', { error: 'x', unsure: true }]])('that ledger is not kept, the others are, also after the app was ended: %s', async (_, reply) => {
    await unanswered('createSettlement', [sent], reply)
    expect(await seen(start())).toEqual([true, false, true])
  })
  it.each<[string, unknown[]]>([['confirmSettlement', ['s1', A]], ['blockMember', ['r1', A, 'x']]])('nothing is kept when it may have changed any: %s', async (name, args) => {
    await unanswered(name, args)
    expect(await seen(start())).toEqual(NONE)
  })
  it.each<[string, string, unknown[], object | null, boolean]>([
    ['it was recorded', 'wasRecorded', ['r1'], { recorded: true }, true],
    ['the same again worked', 'createSettlement', [sent], { success: true }, true],
    ['the same again, and it had been recorded before it was changed', 'createSettlement', [sent], { error: 'x', changed: true }, true],
    ['it was not recorded yet', 'wasRecorded', ['r1'], { recorded: false }, false],
    ['that cannot be told', 'wasRecorded', ['r1'], { error: 'x', access: 'unknown' }, false],
    ['nobody answers that', 'wasRecorded', ['r1'], null, false],
    ['the same again was refused', 'createSettlement', [sent], { error: 'x' }, false],
    ['another one worked', 'createSettlement', [{ ...sent, requestId: 'r2' }], { success: true }, false],
    ['another one was recorded', 'wasRecorded', ['r2'], { recorded: true }, false],
  ])('until it turns out: %s', async (_, name, args, reply, known) => {
    const app = await unanswered()
    const ends = await app.begins(name, args), early = app.asks()
    ends(reply)
    await app.answered(at(A), ledger(A), early)
    expect(disk.has(A)).toBe(false)
    await get(app, at(A), ledger(A))
    expect(disk.has(A)).toBe(known)
  })
  it('a form that is sent again is known by the number in it, and one without by all of it', async () => {
    const app = await unanswered('createTrip', [{ request_id: 'f1', name: 'x' }])
    ;(await app.begins('deleteExpense', ['e1', A, 1]))(null)
    ;(await app.begins('createTrip', [{ request_id: 'f2', name: 'x' }]))({ tripId: B })
    await get(app, '/trips', list())
    expect(disk.size).toBe(0)
    ;(await app.begins('createTrip', [{ request_id: 'f1', name: 'x' }]))({ tripId: B })
    await get(app, '/trips', list()); await get(app, at(A), ledger(A))
    expect([...disk.keys()]).toEqual(['trips'])
    ;(await app.begins('deleteExpense', ['e1', A, 1]))({ success: true })
    await get(app, at(A), ledger(A))
    expect(disk.has(A)).toBe(true)
  })
  it('it was refused: nothing was recorded', async () => {
    const app = await filled()
    ;(await app.begins('createSettlement', [sent]))({ error: 'x' })
    await get(app, at(A), ledger(A))
    expect(disk.has(A)).toBe(true)
  })
})

describe('nobody knew whether it was recorded when the app was ended', () => {
  const form = (id: string) => JSON.stringify({ id, sent: {} }), EXPENSE = `sent:expense:me:${A}`
  /** Opened again, and the server still says what was there before */
  async function again(...kept: [string, string][]) {
    await filled()
    forms = new Map(kept)
    const app = start()
    return { app, before: await seen(app), after: await seen(await filled(app)) }
  }
  it.each([['an expense', EXPENSE], ['a repayment', `sent:settlement:me:${A}:me:mei`]])('%s: that ledger is neither shown nor kept, the others are', async (_, key) => {
    const { before, after } = await again([key, form('r1')])
    expect([before, after]).toEqual([[true, false, true], [true, false, true]])
    expect([...disk.keys()].sort()).toEqual([B, 'trips'])
  })
  it('is not shown either when it cannot be erased', async () => {
    stuck.erase = true
    const { before } = await again([EXPENSE, form('r1')])
    expect(before).toEqual([true, false, true])
  })
  it.each<[string, string, unknown[], object | null, boolean]>([
    ['it was recorded', 'wasRecorded', ['r1'], { recorded: true }, true],
    ['the same again worked', 'createExpense', [{ requestId: 'r1', tripId: A }], { success: true }, true],
    ['it was not recorded yet', 'wasRecorded', ['r1'], { recorded: false }, false],
    ['another one worked', 'createExpense', [{ requestId: 'r2', tripId: A }], { success: true }, false],
    ['the same again was refused', 'createExpense', [{ requestId: 'r1', tripId: A }], { error: 'x' }, false],
  ])('until it turns out: %s', async (_, name, args, reply, known) => {
    const { app } = await again([EXPENSE, form('r1')])
    ;(await app.begins(name, args))(reply)
    await get(app, at(A), ledger(A))
    expect(disk.has(A)).toBe(known)
  })
  it.each([['only that one', false], ['all of it, when that cannot be erased either', true]])('what could not be erased is not seen again once it was recorded: %s', async (_, still) => {
    stuck.erase = true
    const { app } = await again([EXPENSE, form('r1')])
    expect(disk.has(A)).toBe(true)
    stuck.erase = still
    ;(await app.begins('wasRecorded', ['r1']))({ recorded: true })
    // The connection is gone before it was read again, and the app is ended.
    const expected = still ? NONE : [true, false, true]
    expect(await seen(app)).toEqual(expected)
    forms = new Map()
    expect(await seen(start())).toEqual(expected)
  })
  it.each<[string, [string, string], boolean[]]>([
    ['what is in it', [EXPENSE, '{'], [true, false, true]], ['its number', [EXPENSE, '{"id":1}'], [true, false, true]], ['nothing in it', [EXPENSE, 'null'], [true, false, true]],
    ['its ledger', ['sent:expense:me:x', form('r1')], NONE], ['whose it is', ['sent:settlement', form('r1')], NONE],
  ])('when this cannot be read, less is kept: %s', async (_, entry, expected) => {
    const { before, after } = await again(entry)
    expect([before, after]).toEqual([expected, expected])
  })
  it('two that cannot be read count both', async () => {
    const { after } = await again([EXPENSE, '{'], [`sent:expense:me:${B}`, '{'])
    expect(after).toEqual([true, false, false])
  })
  it('nothing is kept when the storage cannot be read', async () => {
    await filled()
    forms = null
    expect(await seen(await filled(start()))).toEqual(NONE)
  })
  it('only the forms of whoever is signed in, and a new ledger has no amounts yet', async () => {
    const { after } = await again([`sent:expense:other:${A}`, form('r1')], ['sent:trip:me', form('r2')])
    expect(after).toEqual(ALL)
  })
  it('is found out again for whoever signs in next', async () => {
    forms = new Map([[`sent:expense:other:${A}`, form('r1')], [`sent:expense:me:${B}`, form('r2')]])
    const app = start()
    const as = (user: string) => async () => { be('signedIn', user); for (const [source, result] of [['/trips', list()], [at(A), ledger(A)], [at(B), ledger(B)]] as const) await get(app, source, { ...result, me: user }); return seen(app) }
    expect(await as('me')()).toEqual([true, true, false])
    expect(await as('other')()).toEqual([true, false, true])
    expect(await as('me')()).toEqual([true, true, false])
  })
})

describe('a ledger that is not mine any more', () => {
  it('is not in the new list', async () => {
    const app = await filled()
    await get(app, '/trips', list([B]))
    expect([...disk.keys()].sort()).toEqual([B, 'trips'])
  })
  it('is not in the new list, and neither that nor the erasing works', async () => {
    const app = await filled()
    stuck.erase = true
    files.write.mockRejectedValueOnce(new Error('full'))
    await get(app, '/trips', list([B]))
    expect(await seen(start())).toEqual(NONE)
  })
  it('the server does not find it', async () => {
    const app = await filled()
    await app.gone(at(A), app.asks())
    expect(await seen(start())).toEqual([true, false, true])
  })
})
it('asks for the list when there are ledgers without one', async () => {
  const app = start()
  expect(app.needsList()).toBe(false)
  await get(app, at(A), ledger(A))
  expect(app.needsList()).toBe(true)
  await get(app, '/trips', list())
  expect(app.needsList()).toBe(false)
})
