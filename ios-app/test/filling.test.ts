import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { write } from '@/lib/write'

vi.mock('../src/Shell', () => ({ OPEN_WINDOW: 'dialog' }))
const { isFilling } = await import('../src/filling')
const { createVisits } = await import('../src/visits')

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
