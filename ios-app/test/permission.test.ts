import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { NoticeState } from '../src/device'
import type { Permission } from '../src/native'
import { createPermission } from '../src/permission'

let allowed: Permission, login: string | null, notices: NoticeState
const start = vi.fn(async () => { notices = 'saving' })
const noticePermission = vi.fn(async () => ({ state: allowed }))
const askForNotices = vi.fn(async () => ({ state: (allowed = 'granted') as Permission }))
const setUp = () => createPermission({ native: { noticePermission, askForNotices }, session: { id: () => login }, device: { getState: () => notices, start } })

beforeEach(() => { vi.clearAllMocks(); allowed = 'denied'; login = 's1'; notices = 'off' })

describe('coming back to the app', () => {
  it('registers once notices were allowed in the settings of the iPhone, and says so', async () => {
    const permission = setUp(), heard = vi.fn()
    await permission.again()
    expect([permission.getState(), start.mock.calls.length]).toEqual(['denied', 0])
    permission.subscribe(heard)
    allowed = 'granted'
    await permission.again()
    await permission.again()
    expect(permission.getState()).toBe('granted')
    expect(heard).toHaveBeenCalledTimes(1)
    expect(start.mock.calls).toEqual([['s1']])
  })
  it.each<NoticeState>(['saving', 'on', 'refused'])('does nothing while the notices are %s', async state => {
    allowed = 'granted'
    notices = state
    await setUp().again()
    expect(start).not.toHaveBeenCalled()
  })
  it.each([[null], ['s2']])('not for a login that is not the same any more when the iPhone answers: %s', async next => {
    allowed = 'granted'
    const back = setUp().again()
    login = next
    await back
    expect(start).not.toHaveBeenCalled()
  })
  it('without an answer of the iPhone nothing changes', async () => {
    const permission = setUp()
    await permission.check()
    noticePermission.mockRejectedValueOnce(new Error('x'))
    await permission.again()
    expect([permission.getState(), start.mock.calls.length]).toEqual(['denied', 0])
  })
})

it('a look from before the answer to the question does not take the answer back', async () => {
  allowed = 'prompt'
  const permission = setUp()
  let late: (answer: { state: Permission }) => void = () => {}
  const asked = permission.ask()
  noticePermission.mockImplementationOnce(() => new Promise(done => { late = done }))
  const look = permission.again()
  await asked
  late({ state: 'prompt' })
  await look
  expect(permission.getState()).toBe('granted')
  expect(start.mock.calls).toEqual([['s1']])
})
