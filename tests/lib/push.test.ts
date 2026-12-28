import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const { build, prune, subs } = vi.hoisted(() => ({ build: vi.fn(), prune: vi.fn(), subs: { list: [] as unknown[] } }))
vi.mock('@block65/webcrypto-web-push', () => ({ buildPushPayload: build }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ from: () => ({ select: () => ({ in: async () => ({ data: subs.list, error: null }) }), delete: () => ({ eq: prune }) }) }),
}))
import { sendPushToUsers } from '@/lib/push'

const payload = { title: 't', body: 'b', url: '/' }
const devices = (n: number) => Array.from({ length: n }, (_, i) => ({ user_id: 'a', endpoint: `https://push.test/${i}`, p256dh: 'p', auth: 'a' }))
const push = vi.fn()

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', push)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  build.mockReset().mockResolvedValue({ method: 'POST' })
  prune.mockReset().mockResolvedValue({})
  push.mockReset().mockImplementation(async () => new Response(null, { status: 201 }))
})
afterEach(() => { vi.useRealTimers() })

it('asks the push service to keep every notice for 3 days', async () => {
  subs.list = devices(1)
  await sendPushToUsers(['a'], payload)
  expect(build.mock.calls[0][0]).toEqual({ data: payload, options: { ttl: 259_200 } })
})

it('forgets a device the push service no longer knows', async () => {
  subs.list = devices(2)
  push.mockResolvedValueOnce(new Response(null, { status: 410 }))
  await sendPushToUsers(['a'], payload)
  expect(prune.mock.calls).toEqual([['endpoint', 'https://push.test/0']])
})

it('reaches every device, at most 6 at a time', async () => {
  subs.list = devices(20)
  let open = 0, most = 0
  push.mockImplementation(async () => { most = Math.max(most, ++open); await new Promise(r => setTimeout(r, 100)); open--; return new Response(null, { status: 201 }) })
  const done = sendPushToUsers(['a'], payload)
  await vi.advanceTimersByTimeAsync(1000)
  await done
  expect([push.mock.calls.length, most]).toEqual([20, 6])
})

it('gives up on silent devices one by one, and on all of them within 25 seconds', async () => {
  subs.list = devices(40)
  // The real one does not follow fake timers
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => { const c = new AbortController(); setTimeout(() => c.abort(), ms); return c.signal })
  push.mockImplementation((_, { signal }: RequestInit) => new Promise((_, fail) => signal!.addEventListener('abort', () => fail(new Error('timeout')))))
  let over = false
  const done = sendPushToUsers(['a'], payload).then(() => { over = true })
  await vi.advanceTimersByTimeAsync(9_000)
  expect(push).toHaveBeenCalledTimes(6)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(push).toHaveBeenCalledTimes(12)
  await vi.advanceTimersByTimeAsync(14_000)
  expect(over).toBe(true)
  await done
})
