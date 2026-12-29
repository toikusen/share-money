import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDevice } from '../src/device'

type Reply = { success: true } | { error: string; final?: true; access?: string }
let registered: boolean
let phoneOf: string | null
let answer: () => Promise<Reply>
const save = vi.fn(() => answer())
const native = {
  phone: async () => ({ version: '1.0', environment: 'sandbox' as const, google: false }),
  registerForNotices: vi.fn(async () => { registered = true; return { token: 'ab' } }),
  unregisterForNotices: vi.fn(async () => { registered = false }),
}
const setUp = () => createDevice({ native, save, memory: { get: () => phoneOf, set: login => { phoneOf = login } } })
const good: Reply = { success: true }

beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks(); registered = false; phoneOf = null; answer = async () => good })
afterEach(() => { vi.useRealTimers() })

describe('whose phone it is', () => {
  it('is said only once the server answered', async () => {
    const device = setUp()
    let done: (reply: Reply) => void = () => {}
    answer = () => new Promise(resolve => { done = resolve })
    const started = device.start('s1')
    await vi.advanceTimersByTimeAsync(0)
    expect(device.getState()).toBe('saving')
    expect(device.belongsTo('s1')).toBe(false)
    done(good)
    await started
    expect(device.getState()).toBe('on')
    expect(device.belongsTo('s1')).toBe(true)
  })
  it('after somebody else signed in: tried until it works, and until then it is nobody\'s', async () => {
    phoneOf = 's1'
    registered = true
    const device = setUp()
    answer = async () => ({ error: 'no connection' })
    await device.start('s2')
    // Nothing for the person before can arrive, and nothing is taken for the new one's
    expect(registered).toBe(false)
    expect([device.belongsTo('s1'), device.belongsTo('s2'), device.getState()]).toEqual([false, false, 'saving'])
    await vi.advanceTimersByTimeAsync(5_000)
    await vi.advanceTimersByTimeAsync(15_000)
    await vi.advanceTimersByTimeAsync(60_000)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(save).toHaveBeenCalledTimes(5)
    expect(registered).toBe(false)
    answer = async () => good
    await vi.advanceTimersByTimeAsync(300_000)
    expect(registered).toBe(true)
    expect(device.belongsTo('s2')).toBe(true)
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(save).toHaveBeenCalledTimes(6)
  })
  it('stops trying after signing out, also with an answer still on its way', async () => {
    const device = setUp()
    answer = async () => ({ error: 'x' })
    await device.start('s1')
    await device.stop()
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(save).toHaveBeenCalledTimes(1)

    let done: (reply: Reply) => void = () => {}
    answer = () => new Promise(resolve => { done = resolve })
    void device.start('s1')
    await vi.advanceTimersByTimeAsync(0)
    await device.stop()
    done(good)
    await vi.advanceTimersByTimeAsync(0)
    expect([device.getState(), phoneOf, registered]).toEqual(['off', null, false])
  })
  it.each<[Reply]>([[{ error: 'x', final: true }], [{ error: 'x', access: 'login' }]])('is not asked for again after %j', async refusal => {
    const device = setUp()
    answer = async () => refusal
    await device.start('s1')
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect([save.mock.calls.length, device.getState(), registered]).toEqual([1, 'refused', false])
  })
  it('the same login keeps its notices when saving again fails', async () => {
    phoneOf = 's1'
    const device = setUp()
    answer = async () => ({ error: 'no connection' })
    await device.start('s1')
    expect([registered, device.belongsTo('s1')]).toEqual([true, true])
  })
  it('coming back does not wait for the next try', async () => {
    const device = setUp()
    answer = async () => ({ error: 'x' })
    await device.start('s1')
    answer = async () => good
    device.retry()
    await vi.advanceTimersByTimeAsync(0)
    expect(device.getState()).toBe('on')
  })
})
