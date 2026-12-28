import { afterEach, expect, it, vi } from 'vitest'

const { after } = vi.hoisted(() => ({ after: vi.fn() }))
vi.mock('next/server', () => ({ after }))
import { inBackground } from '@/lib/background'

const CONTEXT = Symbol.for('__cloudflare-context__')
afterEach(() => { Reflect.deleteProperty(globalThis, CONTEXT); after.mockReset() })

it('starts at once and keeps this request’s Worker alive until it is done', async () => {
  const waitUntil = vi.fn()
  Object.assign(globalThis, { [CONTEXT]: { ctx: { waitUntil }, env: {}, cf: {} } })
  const task = vi.fn(async () => {})
  inBackground(task)
  expect(task).toHaveBeenCalledTimes(1)
  expect(waitUntil).toHaveBeenCalledTimes(1)
  await waitUntil.mock.calls[0][0]
  expect(after).not.toHaveBeenCalled()
})

it('never throws, whatever fails', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  inBackground(async () => { throw new Error('task') })
  await after.mock.calls[0][0]
  after.mockImplementation(() => { throw new Error('outside a request scope') })
  inBackground(async () => {})
  expect(log).toHaveBeenCalledTimes(2)
})

it('says when it started, and lets go of the request before 30 seconds', async () => {
  vi.useFakeTimers()
  const log = vi.spyOn(console, 'error').mockReset().mockImplementation(() => {})
  const task = vi.fn(() => new Promise<void>(() => {}))
  inBackground(task)
  expect(task).toHaveBeenCalledWith(Date.now())
  let over = false
  void after.mock.calls[0][0].then(() => { over = true })
  await vi.advanceTimersByTimeAsync(25_000)
  expect(over).toBe(false)
  await vi.advanceTimersByTimeAsync(4_000)
  expect(over).toBe(true)
  expect(log).toHaveBeenCalledTimes(1)
  vi.useRealTimers()
})
