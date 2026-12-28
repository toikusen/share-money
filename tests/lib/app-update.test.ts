import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAppUpdate, parseVersion } from '@/lib/app-update'

let time = 0
let answer: (signal: AbortSignal) => Promise<Response>
const fetchMock = vi.fn((_url: string, init: RequestInit) => answer(init.signal as AbortSignal))

const serve = (version: unknown) => { answer = async () => Response.json({ version }) }
const watch = (current: string | null = 'v1') => createAppUpdate(current, () => time)

beforeEach(() => {
  time = 0
  fetchMock.mockClear()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

describe('parseVersion', () => {
  it('takes a short plain word and nothing else', () => {
    expect(parseVersion('mjq3k1-0a1b2c3d')).toBe('mjq3k1-0a1b2c3d')
    for (const bad of [undefined, null, '', ' ', 12, {}, ['v1'], '<html>', 'v'.repeat(65)]) expect(parseVersion(bad)).toBeNull()
  })
})

describe('check', () => {
  it('offers a different version, and only a different one', async () => {
    const app = watch()
    serve('v1')
    expect(await app.check()).toBe('same')
    expect(app.isOffered()).toBe(false)
    serve('v2')
    expect(await app.check()).toBe('new')
    expect(app.isOffered()).toBe(true)
  })

  it('withdraws the offer when the deploy is rolled back to this version', async () => {
    const app = watch()
    serve('v2')
    await app.check()
    serve('v1')
    await app.check()
    expect(app.isOffered()).toBe(false)
  })

  it.each<[string, () => Promise<Response>]>([
    ['offline', async () => { throw new TypeError('Failed to fetch') }],
    ['404', async () => new Response('Not found', { status: 404 })],
    ['500 with a version', async () => Response.json({ version: 'v2' }, { status: 500 })],
    ['HTML', async () => new Response('<!doctype html>')],
    ['cut-off JSON', async () => new Response('{"version":"v')],
    ['no version', async () => Response.json({})],
    ['null', async () => Response.json(null)],
    ['a number', async () => Response.json({ version: 2 })],
  ])('treats %s as no answer and keeps an earlier offer', async (_name, bad) => {
    const app = watch()
    answer = bad
    expect(await app.check()).toBe('unknown')
    expect(app.isOffered()).toBe(false)
    serve('v2')
    await app.check()
    answer = bad
    expect(await app.check()).toBe('unknown')
    expect(app.isOffered()).toBe(true)
  })

  it('never offers an update to a page without a version', async () => {
    const app = watch(null)
    serve('v2')
    expect(await app.check()).toBe('same')
    expect(app.isOffered()).toBe(false)
  })

  it('gives up after 8 seconds', async () => {
    vi.useFakeTimers()
    answer = signal => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
    const result = watch().check()
    await vi.advanceTimersByTimeAsync(8_000)
    expect(await result).toBe('unknown')
  })

  it('does not trust an answer that was frozen with the app', async () => {
    let thaw: (response: Response) => void = () => {}
    answer = () => new Promise(resolve => { thaw = resolve })
    const result = watch().check()
    time = 3_600_000
    thaw(Response.json({ version: 'v1' }))
    expect(await result).toBe('unknown')
  })

  it('shares one request between events that fire together', async () => {
    serve('v1')
    const app = watch()
    await Promise.all([app.check(), app.check()])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('lets a newer answer win over an older, slower one', async () => {
    const app = watch()
    let finishFirst: (response: Response) => void = () => {}
    answer = () => new Promise(resolve => { finishFirst = resolve })
    const first = app.check()
    time = 3_000
    serve('v2')
    await app.check()
    finishFirst(Response.json({ version: 'v1' }))
    expect(await first).toBe('new')
    expect(app.isOffered()).toBe(true)
  })
})

describe('checkIfDue', () => {
  it('asks at most once a minute, but retries right after a failure', async () => {
    const app = watch()
    answer = async () => { throw new TypeError('Failed to fetch') }
    app.checkIfDue()
    await vi.waitFor(async () => expect(await app.check()).toBe('unknown'))
    fetchMock.mockClear()
    serve('v1')
    app.checkIfDue()
    await app.check()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    time = 59_999
    app.checkIfDue()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    time = 60_000
    app.checkIfDue()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

describe('dismiss', () => {
  it('stays away until reminded, even when checked again', async () => {
    const app = watch()
    serve('v2')
    await app.check()
    app.dismiss()
    await app.check()
    expect(app.isOffered()).toBe(false)
    app.remind()
    expect(app.isOffered()).toBe(true)
  })
})
