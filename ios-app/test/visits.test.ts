import { beforeEach, expect, it, vi } from 'vitest'
import type { State } from '../src/session'
import { createVisits } from '../src/visits'

let state: State, busy: boolean, page: string
let listeners: (() => void)[]
const open = vi.fn((path: string) => { page = path }), refresh = vi.fn()
const setUp = () => createVisits({
  session: { getState: () => state, subscribe: listener => { listeners.push(listener); return () => {} } },
  busy: () => busy, here: () => page, open, refresh,
})
function become(phase: State['phase'], user: string | null) { state = { phase, user }; listeners.forEach(listener => listener()) }

beforeEach(() => { vi.clearAllMocks(); listeners = []; state = { phase: 'signedIn', user: 'hua' }; busy = false; page = '/trips' })

it('opens at once when nothing is being filled in', () => {
  const visits = setUp()
  visits.arrived('/trips/a', 'x')
  expect(open.mock.calls).toEqual([['/trips/a']])
  expect(visits.getState()).toBeNull()
})
it('is only offered while something is being filled in, the last one of several, and opened once', () => {
  const visits = setUp()
  busy = true
  visits.arrived('/trips/a', 'x')
  visits.arrived('/trips/b', 'y')
  expect(open).not.toHaveBeenCalled()
  expect(visits.getState()).toMatchObject({ path: '/trips/b', text: 'y' })
  visits.accept()
  visits.accept()
  expect(open.mock.calls).toEqual([['/trips/b']])
  expect(visits.getState()).toBeNull()
})
it('the page that is open already only gets its new data, also while something is being filled in', () => {
  const visits = setUp()
  busy = true
  visits.arrived('/trips', 'x')
  expect([open.mock.calls.length, refresh.mock.calls.length, visits.getState()]).toEqual([0, 1, null])
})
it.each<[string, () => void]>([
  ['the person signs out', () => become('signedOut', null)],
  ['the login ends', () => become('expired', 'hua')],
  ['somebody else comes', () => become('signedIn', 'mei')],
])('the offer is gone for good when %s', (_, happens) => {
  const visits = setUp(), heard = vi.fn()
  visits.subscribe(heard)
  busy = true
  visits.arrived('/trips/a', 'x')
  happens()
  expect(visits.getState()).toBeNull()
  expect(heard).toHaveBeenCalledTimes(2)
  become('signedIn', 'hua')
  visits.accept()
  expect(open).not.toHaveBeenCalled()
})
it('the offer stays when the same person gets another login, and goes when refused or when its page was opened', () => {
  const visits = setUp()
  busy = true
  visits.arrived('/trips/a', 'x')
  become('signedIn', 'hua')
  visits.moved()
  expect(visits.getState()).not.toBeNull()
  visits.dismiss()
  expect(visits.getState()).toBeNull()
  visits.arrived('/trips/a', 'x')
  page = '/trips/a'
  visits.moved()
  expect(visits.getState()).toBeNull()
})
it.each<State['phase']>(['starting', 'locked', 'signedOut', 'expired'])('nothing is opened or offered while %s', phase => {
  const visits = setUp()
  state = { phase, user: 'hua' }
  visits.arrived('/trips/a', 'x')
  busy = true
  visits.arrived('/trips/a', 'x')
  expect([open.mock.calls.length, visits.getState()]).toEqual([0, null])
})
it('says what came of it', () => {
  const visits = setUp()
  expect(visits.arrived('/trips/a', 'x')).toBe('opened')
  expect(visits.arrived('/trips/a', 'x')).toBe('opened')
  busy = true
  expect(visits.arrived('/trips/b', 'x')).toBe('offered')
  become('expired', 'hua')
  expect(visits.arrived('/trips/b', 'x')).toBe('refused')
})
