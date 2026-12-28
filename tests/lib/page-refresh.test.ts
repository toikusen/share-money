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
    expect(pageRefresh.isStale()).toBe(true)
    // Another event still asks once, without starting the retries over.
    await pageRefresh.request(refresh)
    expect(at).toHaveLength(6)
    expect(vi.getTimerCount()).toBe(0)
    answer = 'same'
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(0)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(pageRefresh.isStale()).toBe(false)
  })

  it('gives way to the offer when a new version is out', async () => {
    const { pageRefresh } = setUp()
    await pageRefresh.request(refresh)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(pageRefresh.isStale()).toBe(true)
    answer = 'new'
    expect(await pageRefresh.retry()).toBe('new')
    expect(pageRefresh.isStale()).toBe(false)
    expect(refresh).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('saying that the data may be old', () => {
  it('waits four seconds, also when the check never answers', async () => {
    const { pageRefresh } = setUp()
    check.mockImplementationOnce(() => new Promise(() => {}))
    void pageRefresh.request(refresh)
    await vi.advanceTimersByTimeAsync(3_999)
    expect(pageRefresh.isStale()).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(pageRefresh.isStale()).toBe(true)
  })

  it('never happens without an owed refresh', async () => {
    const { pageRefresh } = setUp()
    answer = 'same'
    await pageRefresh.request(refresh)
    answer = 'unknown'
    expect(await pageRefresh.retry()).toBeNull()
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(pageRefresh.isStale()).toBe(false)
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
