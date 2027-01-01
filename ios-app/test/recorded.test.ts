import { existsSync } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The form as in tests/lib/submission.test.ts, with the app's own half of what happens once it is recorded.
const { write, showDone, vibrate } = vi.hoisted(() => ({
  write: vi.fn<(name: string, ...args: unknown[]) => Promise<object>>(),
  showDone: vi.fn<(apply: () => void) => Promise<void>>(),
  vibrate: vi.fn<() => Promise<void>>(),
}))
vi.mock('react', async load => ({
  ...await load<typeof import('react')>(),
  useState: (first: unknown) => [typeof first === 'function' ? first() : first, () => {}],
  useRef: (current: unknown) => ({ current }),
  useEffect: (effect: () => void) => { effect() },
}))
vi.mock('@/lib/use-write', () => ({ NO_CONNECTION: '', useShowDone: () => ({ showDone, showing: false }) }))
vi.mock('@/lib/write', async load => ({ ...await load<typeof import('@/lib/write')>(), write }))
vi.mock('@/lib/recorded', () => import('../src/stand-ins/recorded'))
vi.mock('../src/native', () => ({ native: { vibrate } }))

const kept = new Map<string, string>()
vi.stubGlobal('sessionStorage', { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value) }, removeItem: (key: string) => { kept.delete(key) } })
vi.stubGlobal('window', { location: { href: '' } })

import { readKept, useForgetRecorded, useSubmission } from '@/lib/submission'
import config from '../vite.config'

const EXPENSE = 'expense:me:t1', REPAYMENT = 'settlement:me:t1:me:mei'
const UNSURE = { error: 'x', unsure: true }
const onDone = vi.fn(), send = vi.fn<() => Promise<object>>()
const useForm = (storageKey = EXPENSE) => useSubmission<object>({ storageKey, send, onDone })
const settled = () => new Promise(done => setTimeout(done))
const times = async () => { await settled(); return vibrate.mock.calls.length }

beforeEach(() => {
  vi.resetAllMocks(); kept.clear()
  useForm(EXPENSE).startOver(); useForm(REPAYMENT).startOver()
  showDone.mockImplementation(async apply => apply())
  vibrate.mockResolvedValue()
})

describe('what somebody sent is recorded', () => {
  it.each([EXPENSE, REPAYMENT])('is felt once for each: %s', async key => {
    send.mockResolvedValue({ success: true })
    await useForm(key).submit({}, false)
    expect(await times()).toBe(1)
    await useForm(key).submit({}, false)
    expect(await times()).toBe(2)
  })
  it('is felt at once, not when the page has the new data', async () => {
    send.mockResolvedValue({ success: true }); showDone.mockReturnValue(new Promise(() => {}))
    void useForm().submit({}, false)
    expect(await times()).toBe(1)
  })
  it('is felt when it turns out the second time it is sent, and not before', async () => {
    send.mockResolvedValueOnce(UNSURE).mockResolvedValueOnce({ success: true })
    const form = useForm()
    await form.submit({}, false)
    expect(await times()).toBe(0)
    await form.submit({}, false)
    expect(await times()).toBe(1)
  })
  it('is felt once when it was closed, sent again, and both are answered', async () => {
    const answers: ((reply: object) => void)[] = []
    send.mockImplementation(() => new Promise(done => { answers.push(done) }))
    const both = [useForm().submit({}, false), useForm().submit({}, false)]
    answers.forEach(answer => answer({ success: true }))
    await Promise.all(both)
    expect(await times()).toBe(1)
  })
  it.each<[string, object, boolean, number]>([['recorded', { recorded: true }, false, 1], ['recorded, and changed since', { recorded: true }, true, 0], ['not yet', { recorded: false }, false, 0], ['no answer', UNSURE, false, 0]])('asked with 重新整理: %s', async (_, reply, edited, felt) => {
    send.mockResolvedValue(UNSURE); write.mockResolvedValue(reply)
    const form = useForm()
    await form.submit({}, false)
    await form.refresh(edited)
    expect(await times()).toBe(felt)
  })
})

describe('nothing is felt', () => {
  it.each<[string, object]>([['refused', { error: 'x' }], ['no answer', UNSURE], ['only the earlier one is recorded', { error: 'x', changed: true }]])('%s', async (_, reply) => {
    send.mockResolvedValue(reply)
    await useForm().submit({}, false)
    expect(await times()).toBe(0)
  })
  it('a new ledger', async () => {
    send.mockResolvedValue({ tripId: 't2' })
    await useForm('trip:me').submit({}, false)
    expect(await times()).toBe(0)
  })
  it('the app asked by itself', async () => {
    send.mockResolvedValue(UNSURE); write.mockResolvedValue({ recorded: true })
    await useForm().submit({}, false)
    useForgetRecorded(EXPENSE)
    expect(await times()).toBe(0)
    expect(readKept(EXPENSE)).toBeNull()
  })
})

it.each<[string, () => Promise<void>]>([['fails', async () => { throw new Error('native') }], ['throws', () => { throw new Error('native') }], ['never ends', () => new Promise(() => {})]])('the form closes as ever when it %s', async (_, native) => {
  vibrate.mockImplementation(native)
  send.mockResolvedValue({ success: true })
  await useForm().submit({}, false)
  expect(await times()).toBe(1)
  expect(onDone).toHaveBeenCalledTimes(1)
  expect(kept.size).toBe(0)
})

it('is what the app is built with', () => {
  const aliases = config({ mode: 'trial' }).resolve?.alias as { find: string | RegExp; replacement: string }[]
  const first = aliases.find(({ find }) => (typeof find === 'string' ? find === '@/lib/recorded' : find.test('@/lib/recorded')))
  expect(first?.replacement).toMatch(/stand-ins\/recorded\.ts$/)
  expect(existsSync(first!.replacement)).toBe(true)
})
