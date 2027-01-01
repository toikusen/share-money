import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { VersionCheck } from '@/lib/app-update'
import { createPageRefresh } from '@/lib/utils/refresh'
import { createPull } from '../src/pull'
import { readNow } from '../src/read-now'

let answers: ((answer: VersionCheck) => void)[], done: ReturnType<typeof vi.fn<() => void>>
const check = () => new Promise<VersionCheck>(answer => { answers.push(answer) })
beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal('document', { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }); vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} }); answers = []; done = vi.fn() })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })
const settle = () => vi.advanceTimersByTimeAsync(0)

it.each<[string, () => Promise<unknown>]>([['read', async () => 'same'], ['not read', async () => 'unknown'], ['failed', async () => { throw new Error('x') }]])('what turns is put away once: %s', async (_, read) => {
  await createPull({ read, mayPull: () => true, done })()
  expect(done).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})
it('and when no answer ever comes', async () => {
  const pulled = createPull({ read: () => new Promise(() => {}), mayPull: () => true, done })
  void pulled()
  await vi.advanceTimersByTimeAsync(19_999)
  expect(done).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(done).toHaveBeenCalledTimes(1)
})
it('pulled twice it is read once, and after that it can be pulled again', async () => {
  const refresh = createPageRefresh(check), show = vi.fn()
  const pulled = createPull({ read: () => readNow(refresh, show), mayPull: () => true, done })
  void pulled(); void pulled()
  await settle()
  expect([answers.length, done.mock.calls.length]).toEqual([1, 0])
  answers[0]('same'); await settle()
  expect([show.mock.calls.length, done.mock.calls.length]).toEqual([1, 1])
  void pulled(); await settle()
  expect(answers.length).toBe(2)
})
it('nothing is read under a window or when nobody is signed in', async () => {
  const read = vi.fn(async () => {})
  await createPull({ read, mayPull: () => false, done })()
  expect([read.mock.calls.length, done.mock.calls.length]).toEqual([0, 1])
})
it('reads at once, also while the next try would only come later, and says by itself that it did not work', async () => {
  const refresh = createPageRefresh(check), show = vi.fn(), stop = refresh.watch()
  const first = readNow(refresh, show)
  await settle(); answers[0]('unknown'); await first
  // The next try is two seconds away.
  const second = readNow(refresh, show)
  await settle()
  expect(answers.length).toBe(2)
  answers[1]('unknown'); await second
  await vi.advanceTimersByTimeAsync(4_000)
  expect(refresh.getState()).toBe('stale')
  const third = readNow(refresh, show)
  await settle(); answers.at(-1)!('same'); await third
  expect([refresh.getState(), show.mock.calls.length]).toEqual(['fresh', 1])
  stop()
})
