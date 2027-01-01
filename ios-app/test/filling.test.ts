import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { write } from '@/lib/write'
import type { State } from '../src/session'

vi.mock('../src/Shell', () => ({ OPEN_WINDOW: 'dialog' }))
const { isFilling } = await import('../src/filling')
const { createVisits } = await import('../src/visits')
const { createLinks } = await import('../src/links')

let answer: (response: Response) => void
beforeEach(() => {
  // A page with nothing open and no field in use
  vi.stubGlobal('document', { querySelector: () => null })
  vi.stubGlobal('navigator', { onLine: true })
  vi.stubGlobal('fetch', () => new Promise<Response>(done => { answer = done }))
})
afterEach(() => { vi.unstubAllGlobals() })

// Both buttons are outside of any form.
it.each<[string, () => Promise<unknown>, object]>([
  ['the account is being deleted', () => write('deleteAccount'), { success: true }],
  ['a ledger is being joined', () => write('joinTrip', 'token', null), { tripId: 't1' }],
  ['joining is being refused', () => write('joinTrip', 'token', null), { error: 'x' }],
])('a notice is only offered while %s, and opens once the answer is there', async (_, press, result) => {
  const open = vi.fn()
  const visits = createVisits({ session: { getState: () => ({ phase: 'signedIn', user: 'hua' }), subscribe: () => () => {} }, busy: isFilling, here: () => '/settings', open, refresh: vi.fn() })
  expect(isFilling()).toBe(false)
  const pressed = press()
  visits.arrived('/trips/a', 'x')
  expect(open).not.toHaveBeenCalled()
  expect(visits.getState()).toMatchObject({ path: '/trips/a' })
  answer(Response.json({ result }))
  await pressed
  visits.arrived('/trips/a', 'x')
  expect(open.mock.calls).toEqual([['/trips/a']])
})

const visitsHere = (open: (path: string) => void) => createVisits({ session: { getState: () => ({ phase: 'signedIn', user: 'hua' }), subscribe: () => () => {} }, busy: isFilling, here: () => '/settings', open, refresh: vi.fn() })
it.each<[string, () => Promise<unknown>]>([
  ['the token of the phone', () => write('saveDevice', { token: 'a', environment: 'sandbox', appVersion: '1' })],
  ['what Apple gave', () => write('saveAppleGrant', 'code', null)],
])('what the app sends by itself is nothing to wait for: %s', async (_, send) => {
  const open = vi.fn(), visits = visitsHere(open)
  const sending = send()
  expect(visits.arrived('/trips/a', 'x')).toBe('opened')
  const own = answer, joining = write('joinTrip', 'token', null)
  expect(visits.arrived('/trips/b', 'x')).toBe('offered')
  answer(Response.json({ result: { tripId: 't1' } }))
  await joining
  expect(visits.arrived('/trips/c', 'x')).toBe('opened')
  own(Response.json({ result: { error: 'x' } }))
  await sending
  expect(isFilling()).toBe(false)
})
it('an invite is only offered to somebody who is back while what they pressed before still waits for its answer', async () => {
  let state: State = { phase: 'expired', user: 'hua' }
  const listeners: (() => void)[] = [], open = vi.fn()
  const session = { getState: () => state, subscribe: (listener: () => void) => { listeners.push(listener); return () => {} } }
  const visits = createVisits({ session, busy: isFilling, here: () => '/trips', open, refresh: vi.fn() })
  const site = 'https://share.example', path = '/join/b0000000-0000-4000-8000-00000000000a'
  const links = createLinks({ session, visits, invite: { keep: () => {}, claim: () => {} }, site, startOver: vi.fn() })
  const joining = write('joinTrip', 'token', null)
  links.arrived({ url: site + path })
  state = { phase: 'signedIn', user: 'hua' }
  listeners.forEach(listener => listener())
  links.entered()
  expect([open.mock.calls.length, visits.getState()?.path]).toEqual([0, path])
  answer(Response.json({ result: { tripId: 't1' } }))
  await joining
})
