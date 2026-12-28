import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VersionCheck } from '@/lib/app-update'
import { createPageRefresh } from '@/lib/utils/refresh'

const MINUTE = 60_000
let page: EventTarget & { visibilityState: string }
let answer: VersionCheck
const check = vi.fn(async () => answer)
const refresh = vi.fn()

function show(state: 'visible' | 'hidden') {
  page.visibilityState = state
  page.dispatchEvent(new Event('visibilitychange'))
}

function setUp() {
  const pageRefresh = createPageRefresh(check)
  return { pageRefresh, unmount: pageRefresh.watch() }
}

beforeEach(() => {
  vi.useFakeTimers()
  page = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  vi.stubGlobal('document', page)
  vi.stubGlobal('window', new EventTarget())
  check.mockClear()
  refresh.mockClear()
  answer = 'unknown'
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('an owed refresh', () => {
  it('is paid by a retry, once for everyone who asked', async () => {
    const { pageRefresh } = setUp()
    await pageRefresh.request(refresh)
    await pageRefresh.request(refresh)
    await pageRefresh.request(refresh)
    expect(check).toHaveBeenCalledTimes(1)
    answer = 'same'
    await vi.advanceTimersByTimeAsync(10 * MINUTE)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(check).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('is paid once when several checks answer together', async () => {
    const { pageRefresh } = setUp()
    answer = 'same'
    await Promise.all([pageRefresh.request(refresh), pageRefresh.request(refresh), pageRefresh.retry()])
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('is retried five times, further and further apart, then rests', async () => {
    const { pageRefresh } = setUp()
    await pageRefresh.request(refresh)
    const at: number[] = []
    const start = Date.now()
    check.mockImplementation(async () => { at.push((Date.now() - start) / 1000); return answer })
    await vi.advanceTimersByTimeAsync(60 * MINUTE)
    expect(at).toEqual([2, 7, 22, 52, 112])
    expect(vi.getTimerCount()).toBe(0)
    expect(pageRefresh.getState()).toBe('stale')
    // Another event still asks once, without starting the retries over.
    await pageRefresh.request(refresh)
    expect(at).toHaveLength(6)
    expect(vi.getTimerCount()).toBe(0)
    answer = 'same'
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(0)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(pageRefresh.getState()).toBe('fresh')
  })

  it('stays owed when the answer then is a new version, without more retries', async () => {
    const { pageRefresh } = setUp()
    await pageRefresh.request(refresh)
    answer = 'new'
    // At once, not after the four seconds: the amounts are known to be missing something.
    expect(await pageRefresh.retry()).toBe('new')
    expect(pageRefresh.getState()).toBe('outdated')
    expect(vi.getTimerCount()).toBe(0)
    for (const later of ['unknown', 'new'] as const) {
      answer = later
      await pageRefresh.request(refresh)
      expect(pageRefresh.getState()).toBe('outdated')
      expect(vi.getTimerCount()).toBe(0)
    }
    expect(refresh).not.toHaveBeenCalled()
    // Rolled back: the page can catch up after all.
    answer = 'same'
    await pageRefresh.retry()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(pageRefresh.getState()).toBe('fresh')
  })

  it('stays owed when a slow first answer is a new version', async () => {
    const { pageRefresh } = setUp()
    let finish = (result: VersionCheck) => void result
    check.mockImplementationOnce(() => new Promise<VersionCheck>(resolve => { finish = resolve as typeof finish }))
    const asked = pageRefresh.request(refresh)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(pageRefresh.getState()).toBe('stale')
    finish('new')
    await asked
    expect(pageRefresh.getState()).toBe('outdated')
  })

  it('leaves a new version alone to the offer when nothing was missed', async () => {
    const { pageRefresh } = setUp()
    answer = 'new'
    await pageRefresh.request(refresh)
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(pageRefresh.getState()).toBe('fresh')
    expect(refresh).not.toHaveBeenCalled()
    expect(check).toHaveBeenCalledTimes(1)
  })
})

describe('saying that the data may be old', () => {
  it('waits four seconds, also when the check never answers', async () => {
    const { pageRefresh } = setUp()
    check.mockImplementationOnce(() => new Promise(() => {}))
    void pageRefresh.request(refresh)
    await vi.advanceTimersByTimeAsync(3_999)
    expect(pageRefresh.getState()).toBe('fresh')
    await vi.advanceTimersByTimeAsync(1)
    expect(pageRefresh.getState()).toBe('stale')
  })

  it('never happens without an owed refresh', async () => {
    const { pageRefresh } = setUp()
    answer = 'same'
    await pageRefresh.request(refresh)
    answer = 'unknown'
    expect(await pageRefresh.retry()).toBeNull()
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(pageRefresh.getState()).toBe('fresh')
    expect(check).toHaveBeenCalledTimes(1)
  })
})

describe('timers', () => {
  it('rest while the app is hidden and start over when it comes back', async () => {
    const { pageRefresh } = setUp()
    await pageRefresh.request(refresh)
    show('hidden')
    expect(vi.getTimerCount()).toBe(0)
    await pageRefresh.request(refresh) // a change arrives in the background
    expect(vi.getTimerCount()).toBe(0)
    const asked = check.mock.calls.length
    await vi.advanceTimersByTimeAsync(60 * MINUTE)
    expect(check).toHaveBeenCalledTimes(asked)
    answer = 'same'
    show('visible')
    await vi.advanceTimersByTimeAsync(0)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('are cleared when the page goes away', async () => {
    const { pageRefresh } = setUp()
    await pageRefresh.request(refresh)
    expect(vi.getTimerCount()).toBe(2)
    window.dispatchEvent(new Event('pagehide'))
    expect(vi.getTimerCount()).toBe(0)
  })

  it('are cleared on unmount, and a late answer starts none', async () => {
    const { pageRefresh, unmount } = setUp()
    await pageRefresh.request(refresh)
    const late = pageRefresh.retry()
    unmount()
    await late
    expect(vi.getTimerCount()).toBe(0)
    const asked = check.mock.calls.length
    window.dispatchEvent(new Event('online'))
    show('visible')
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(check).toHaveBeenCalledTimes(asked)
  })
})

describe('after a write failed', () => {
  it('waits until the page itself answers, not only /version', async () => {
    const pageAnswers = vi.fn(async () => false)
    const pageRefresh = createPageRefresh(check, pageAnswers)
    const unmount = pageRefresh.watch()
    answer = 'same'
    await pageRefresh.request(refresh, true)
    expect(refresh).not.toHaveBeenCalled()
    pageAnswers.mockResolvedValue(true)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(refresh).toHaveBeenCalledTimes(1)
    pageAnswers.mockClear()
    await pageRefresh.request(refresh)
    expect(pageAnswers).not.toHaveBeenCalled()
    unmount()
  })
})

describe('after saving something', () => {
  it('is quiet once the page shows it', async () => {
    const { pageRefresh } = setUp()
    answer = 'same'
    expect(await pageRefresh.saved(refresh)).toBe('same')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect([pageRefresh.getState(), pageRefresh.isSavedUnseen()]).toEqual(['fresh', false])
  })

  it('says so when a new version is out, even if nothing was missed before', async () => {
    const { pageRefresh } = setUp()
    answer = 'new'
    expect(await pageRefresh.saved(refresh)).toBe('new')
    expect(refresh).not.toHaveBeenCalled()
    expect([pageRefresh.getState(), pageRefresh.isSavedUnseen()]).toEqual(['outdated', true])
  })

  it('says so at once without a connection, and stops when a retry works', async () => {
    const { pageRefresh } = setUp()
    await pageRefresh.saved(refresh)
    expect([pageRefresh.getState(), pageRefresh.isSavedUnseen()]).toEqual(['stale', true])
    answer = 'same'
    await vi.advanceTimersByTimeAsync(2_000)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(pageRefresh.isSavedUnseen()).toBe(false)
  })

  it('a refresh for another reason does not hide that a new version keeps it from showing', async () => {
    const { pageRefresh } = setUp()
    answer = 'new'
    await Promise.all([pageRefresh.request(refresh), pageRefresh.saved(refresh)])
    expect([pageRefresh.getState(), pageRefresh.isSavedUnseen()]).toEqual(['outdated', true])
  })

  it.each(['new', 'unknown'] as const)('something recorded earlier (%s version): the page is old, but nothing is said to be saved now', async version => {
    const { pageRefresh } = setUp()
    answer = version
    expect(await pageRefresh.changedBefore(refresh)).toBe(version)
    await vi.advanceTimersByTimeAsync(4_000)
    expect([pageRefresh.getState(), pageRefresh.isSavedUnseen()]).toEqual([version === 'new' ? 'outdated' : 'stale', false])
  })
})
