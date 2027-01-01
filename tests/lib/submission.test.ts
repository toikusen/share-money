import { beforeEach, describe, expect, it, vi } from 'vitest'

// The form without a page: what it shows is what `useState` was set to, and a page that loads again is `showDone`.
const { write, showDone, troubles } = vi.hoisted(() => ({
  write: vi.fn<(name: string, ...args: unknown[]) => Promise<object>>(),
  showDone: vi.fn<(apply: () => void, outcome?: string) => Promise<void>>(),
  troubles: [] as unknown[],
}))
vi.mock('react', async load => ({
  ...await load<typeof import('react')>(),
  useState: (first: unknown) => [typeof first === 'function' ? first() : first, (next: unknown) => { if (typeof next !== 'boolean') troubles.push(next) }],
  useRef: (current: unknown) => ({ current }),
  useEffect: (effect: () => void) => { effect() },
}))
vi.mock('@/lib/use-write', () => ({ NO_CONNECTION: '現在連不上', useShowDone: () => ({ showDone, showing: false }) }))
vi.mock('@/lib/write', async load => ({ ...await load<typeof import('@/lib/write')>(), write }))

const kept = new Map<string, string>()
const vibrate = vi.fn()
vi.stubGlobal('sessionStorage', { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value) }, removeItem: (key: string) => { kept.delete(key) } })
vi.stubGlobal('window', { location: { href: 'https://site.test/trips/t1' } })
vi.stubGlobal('navigator', { vibrate })

import { EARLIER, useForgetRecorded, useSubmission } from '@/lib/submission'

type Values = { amount: number }
const KEY = 'expense:me:t1', VALUES = { amount: 100 }
const UNSURE = { error: '等太久', unsure: true }
const onDone = vi.fn(), send = vi.fn<(id: string, values: Values) => Promise<object>>()
const useForm = (leave?: (reply: object) => void) => useSubmission<Values>({ storageKey: KEY, send, onDone, leave })
const outcomes = () => showDone.mock.calls.map(([, outcome]) => outcome ?? 'reload')

beforeEach(() => {
  vi.clearAllMocks(); kept.clear(); troubles.length = 0
  showDone.mockImplementation(async apply => apply())
  const form = useForm(); form.startOver(); troubles.length = 0
})

describe('a form on the website', () => {
  it('recorded: it closes with the new data, and nothing is left of it', async () => {
    send.mockResolvedValue({ success: true })
    await useForm().submit(VALUES, false)
    expect([onDone.mock.calls.length, outcomes(), kept.size, troubles.at(-1)]).toEqual([1, ['reload'], 0, null])
  })
  it('recorded, and it leads to another page', async () => {
    const reply = { tripId: 't2' }, leave = vi.fn()
    send.mockResolvedValue(reply)
    await useForm(leave).submit(VALUES, false)
    expect(leave).toHaveBeenCalledExactlyOnceWith(reply)
    expect(showDone).not.toHaveBeenCalled()
  })
  it('refused: says why, and it is not kept', async () => {
    send.mockResolvedValue({ error: '金額不對' })
    await useForm().submit(VALUES, false)
    expect([onDone.mock.calls.length, outcomes(), kept.size, troubles.at(-1)]).toEqual([0, [], 0, { error: '金額不對' }])
  })
  it('without an answer: it stays, and is sent again as the same one', async () => {
    send.mockResolvedValueOnce(UNSURE).mockResolvedValueOnce({ error: '金額不對' }).mockResolvedValueOnce({ success: true })
    const form = useForm()
    await form.submit(VALUES, false)
    expect([onDone.mock.calls.length, kept.size, troubles.at(-1)]).toEqual([0, 1, UNSURE])
    await form.submit(VALUES, false)
    expect([onDone.mock.calls.length, kept.size, troubles.at(-1)]).toEqual([0, 1, { error: `金額不對${EARLIER}`, unsure: true }])
    await form.submit(VALUES, false)
    expect([onDone.mock.calls.length, kept.size]).toEqual([1, 0])
    expect(new Set(send.mock.calls.map(([id]) => id)).size).toBe(1)
  })
  it('the earlier one is recorded and this one is not: says so over the new data', async () => {
    const reply = { error: '先前的已經記到了', changed: true }
    send.mockResolvedValue(reply)
    await useForm().submit(VALUES, false)
    expect([onDone.mock.calls.length, outcomes(), kept.size, troubles.at(-1)]).toEqual([0, ['notSaved'], 0, reply])
  })
  it.each<[string, object, boolean, number, string[], string | null]>([
    ['recorded', { recorded: true }, false, 1, ['reload'], null],
    ['recorded, and changed since', { recorded: true }, true, 0, ['notSaved'], '先前送出的已經記到了'],
    ['not yet', { recorded: false }, false, 0, [], '目前還沒有記到'],
    ['no connection', { error: 'x' }, false, 0, [], '現在連不上'],
  ])('asked with 重新整理: %s', async (_, reply, edited, closed, shown, text) => {
    send.mockResolvedValue(UNSURE); write.mockResolvedValue(reply)
    const form = useForm()
    await form.submit(VALUES, false)
    const trouble = await form.refresh(edited)
    expect(write).toHaveBeenCalledExactlyOnceWith('wasRecorded', send.mock.calls[0][0])
    expect([onDone.mock.calls.length, outcomes()]).toEqual([closed, shown])
    if (text) expect(trouble?.error).toContain(text)
    else expect(trouble).toBeNull()
  })
  it.each([[true, 0], [false, 1]])('asked about by the page itself, recorded %s: nothing is shown', async (recorded, left) => {
    send.mockResolvedValue(UNSURE); write.mockResolvedValue({ recorded })
    await useForm().submit(VALUES, false)
    useForgetRecorded(KEY)
    await vi.waitFor(() => expect(kept.size).toBe(left))
    expect(write).toHaveBeenCalledTimes(1)
    expect(showDone).not.toHaveBeenCalled()
  })
  it('never vibrates', async () => {
    send.mockResolvedValue({ success: true })
    await useForm().submit(VALUES, false)
    expect(vibrate).not.toHaveBeenCalled()
  })
})
