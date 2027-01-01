import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { NoticeState } from '../src/device'
import type { State } from '../src/session'
import { createTaps } from '../src/taps'

let state: State, id: string | null, notices: NoticeState, phoneOf: string | null, view: string, time: number
let listeners: (() => void)[]
const open = vi.fn(), refresh = vi.fn()
const subscribe = (listener: () => void) => { listeners.push(listener); return () => {} }
const tell = () => listeners.forEach(listener => listener())
const setUp = () => createTaps({
  session: { getState: () => state, id: () => id, subscribe },
  device: { getState: () => notices, belongsTo: login => login !== null && login === phoneOf, subscribe },
  open, refresh, view: () => view, now: () => time,
})
function login(next: string | null, phase: State['phase'] = 'signedIn') { id = next; state = { phase, user: next }; tell() }
function answer(next: NoticeState) { notices = next; if (next === 'on') phoneOf = id; tell() }
const TAP = { url: '/trips/a', opened: true }

beforeEach(() => { vi.clearAllMocks(); listeners = []; state = { phase: 'starting', user: null }; id = null; notices = 'off'; phoneOf = null; view = 'trips'; time = 1_000_000 })

describe('a tap that starts the app', () => {
  it('opens once the login was read, when the phone is known to be its', () => {
    phoneOf = 's1'
    setUp().arrived(TAP)
    expect(open).not.toHaveBeenCalled()
    login('s1')
    expect(open.mock.calls).toEqual([['/trips/a']])
    answer('on')
    expect(open).toHaveBeenCalledTimes(1)
  })
  it('waits while the phone is locked', () => {
    phoneOf = 's1'
    login(null, 'locked')
    setUp().arrived(TAP)
    login('s1')
    expect(open).toHaveBeenCalledTimes(1)
  })
  it('waits for the server when nobody knows whose phone it is', () => {
    setUp().arrived(TAP)
    login('s1')
    answer('saving')
    expect(open).not.toHaveBeenCalled()
    answer('on')
    expect(open).toHaveBeenCalledTimes(1)
  })
  it.each<[string, (taps: ReturnType<typeof setUp>) => void]>([
    ['the server refuses', () => answer('refused')],
    ['notices are not allowed', taps => taps.drop()],
    ['that login signs out', () => login(null, 'signedOut')],
    ['that login ends', () => login(null, 'expired')],
    ['somebody else is signed in', () => login('s2')],
    ['the user went somewhere else', () => { view = 'a form' }],
  ])('is dropped for good when %s', (_, happens) => {
    const taps = setUp()
    taps.arrived(TAP)
    login('s1')
    happens(taps)
    login(id ?? 's2')
    answer('on')
    expect(open).not.toHaveBeenCalled()
  })
  it.each([[15_000, 1], [15_001, 0], [-1, 0]])('certain %i ms after it: opened %i times, and never later', (ms, times) => {
    setUp().arrived(TAP)
    login('s1')
    time += ms
    answer('on')
    expect(open).toHaveBeenCalledTimes(times)
    time = 1_000_000
    answer('on')
    expect(open).toHaveBeenCalledTimes(times)
  })
  it('is dropped when the phone was locked for too long', () => {
    phoneOf = 's1'
    login(null, 'locked')
    setUp().arrived(TAP)
    time += 60_000
    login('s1')
    expect(open).not.toHaveBeenCalled()
  })
  it('is dropped when nobody is signed in, whoever signs in then', () => {
    setUp().arrived(TAP)
    login(null, 'signedOut')
    login('s1')
    answer('on')
    expect(open).not.toHaveBeenCalled()
  })
})

describe('while the app is open', () => {
  it('opens at once or loads again, only when the phone is mine', () => {
    const taps = setUp()
    login('s1')
    taps.arrived(TAP)
    taps.arrived({ ...TAP, opened: false })
    // Not kept for later either
    answer('on')
    expect([open.mock.calls.length, refresh.mock.calls.length]).toEqual([0, 0])
    view = 'a form'
    taps.arrived(TAP)
    taps.arrived({ ...TAP, opened: false })
    expect([open.mock.calls.length, refresh.mock.calls.length]).toEqual([1, 1])
  })
})
