import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest'

const { build, prune, subs } = vi.hoisted(() => ({ build: vi.fn(), prune: vi.fn(), subs: { list: [] as unknown[], wait: null as unknown } }))
vi.mock('@block65/webcrypto-web-push', () => ({ buildPushPayload: build }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ rpc: () => ({ abortSignal: async () => ({ data: [], error: null }) }), from: () => ({ select: () => ({ in: () => ({ order: async () => { await subs.wait; return { data: subs.list, error: null } } }) }), delete: () => ({ in: prune }) }) }),
}))
import { sendPushToUsers } from '@/lib/push'

const payload = { title: 't', body: 'b', url: '/' }
const devices = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `d${i}`, user_id: 'a', endpoint: `https://push.test/${i}`, p256dh: 'p', auth: 'a' }))
const push = vi.fn()
let warn: MockInstance
/** Never answers; ends when it is told to */
const silent = (_: unknown, { signal }: RequestInit) => new Promise((_, fail) => signal!.addEventListener('abort', () => fail(new Error('timeout'))))

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', push)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  warn = vi.spyOn(console, 'warn').mockReset().mockImplementation(() => {})
  subs.wait = null
  build.mockReset().mockResolvedValue({ method: 'POST' })
  prune.mockReset().mockResolvedValue({})
  push.mockReset().mockImplementation(async () => new Response(null, { status: 201 }))
})
afterEach(() => { vi.useRealTimers() })

it('asks the push service to keep every notice for 3 days', async () => {
  subs.list = devices(1)
  await sendPushToUsers(['a'], payload, Date.now())
  expect(build.mock.calls[0][0]).toEqual({ data: payload, options: { ttl: 259_200 } })
})

it('forgets the devices the push service no longer knows, in one request', async () => {
  subs.list = devices(4)
  push.mockResolvedValueOnce(new Response(null, { status: 410 })).mockResolvedValueOnce(new Response(null, { status: 404 }))
  await sendPushToUsers(['a'], payload, Date.now())
  expect(prune.mock.calls).toEqual([['id', ['d0', 'd1']]])
})

it('reaches every device, at most 6 at a time', async () => {
  subs.list = devices(20)
  let open = 0, most = 0
  push.mockImplementation(async () => { most = Math.max(most, ++open); await new Promise(r => setTimeout(r, 100)); open--; return new Response(null, { status: 201 }) })
  const done = sendPushToUsers(['a'], payload, Date.now())
  await vi.advanceTimersByTimeAsync(1000)
  await done
  expect([push.mock.calls.length, most]).toEqual([20, 6])
})

// The real one does not follow fake timers
const fakeTimeouts = () => vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => { const c = new AbortController(); setTimeout(() => c.abort(), ms); return c.signal })

it('gives up on silent devices one by one, on all of them within 25 seconds, and logs only how many', async () => {
  fakeTimeouts()
  subs.list = devices(30)
  push.mockImplementation(silent)
  let over = false
  const done = sendPushToUsers(['a'], payload, Date.now()).then(() => { over = true })
  await vi.advanceTimersByTimeAsync(9_000)
  expect(push).toHaveBeenCalledTimes(6)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(push).toHaveBeenCalledTimes(12)
  await vi.advanceTimersByTimeAsync(14_000)
  expect(over).toBe(true)
  await done
  expect(warn.mock.calls).toEqual([['Push notices given up', { outOfTime: 18, overLimit: 0 }]])
  expect(JSON.stringify([warn.mock.calls, vi.mocked(console.error).mock.calls])).not.toContain('push.test')
})

it('counts the time from the start of the background work, lookups included', async () => {
  fakeTimeouts()
  const startedAt = Date.now()
  await vi.advanceTimersByTimeAsync(4_000) // the member list
  subs.list = devices(30)
  subs.wait = new Promise(r => setTimeout(r, 8_000)) // the devices
  push.mockImplementation(silent)
  let over = 0
  const done = sendPushToUsers(['a'], payload, startedAt).then(() => { over = Date.now() - startedAt })
  await vi.advanceTimersByTimeAsync(40_000)
  await done
  expect(over).toBe(22_000)
  expect(warn.mock.calls).toEqual([['Push notices given up', { outOfTime: 24, overLimit: 0 }]])
})

it('leaves 16 of 50 connections for the database, and reaches everybody on their newest device first', async () => {
  const people = Array.from({ length: 20 }, (_, i) => `u${i}`)
  // Newest first, the way they are asked for: u0 has 40 devices newer than anyone else's
  subs.list = [...people.flatMap(user => Array.from({ length: user === 'u0' ? 40 : 2 }, (_, i) => ({ id: `${user}-${i}`, user_id: user, endpoint: `https://push.test/${user}/${i}`, p256dh: 'p', auth: 'a' })))]
  push.mockImplementation(async () => new Response(null, { status: 410 }))
  await sendPushToUsers(people, payload, Date.now())
  const urls = push.mock.calls.map(([url]) => String(url))
  expect(urls.slice(0, 20).sort()).toEqual(people.map(user => `https://push.test/${user}/0`).sort())
  expect(urls).toHaveLength(34)
  expect(prune).toHaveBeenCalledTimes(1)
  expect(warn.mock.calls).toEqual([['Push notices given up', { outOfTime: 0, overLimit: 78 - 34 }]])
})
