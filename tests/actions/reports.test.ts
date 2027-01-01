import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { rpc, adminRpc, sendPush, background } = vi.hoisted(() => ({ rpc: vi.fn(), adminRpc: vi.fn(), sendPush: vi.fn(), background: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ rpc }) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: adminRpc }) }))
vi.mock('@/lib/background', () => ({ inBackground: background }))
vi.mock('@/lib/push', () => ({ sendPushToUsers: sendPush }))

import { sendReportAction } from '@/lib/actions/reports'
import { appMessage, reportReceivedPayload } from '@/lib/notify'
import { reportHandlers, reportsFor } from '@/lib/reports'
import { waitingText } from '@/lib/utils/reports'

const H1 = '00000000-0000-4000-8000-00000000000a', H2 = '00000000-0000-4000-8000-00000000000b'
const report = () => sendReportAction('q1', 'expense', 't1', 'e1')
let logged: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  for (const mock of [rpc, adminRpc, sendPush]) mock.mockReset()
  background.mockReset().mockImplementation((task: (startedAt: number) => unknown) => { void task(5) })
  logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.stubEnv('REPORT_HANDLERS', `${H1},${H2}`)
})
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.useRealTimers() })

describe('sending a report', () => {
  it.each(['received', 'updated'])('%s: kept, and whoever handles them is told nothing about it', async status => {
    rpc.mockResolvedValue({ data: { status, tell: true }, error: null })
    expect(await report()).toEqual({ success: true })
    expect(rpc).toHaveBeenCalledExactlyOnceWith('send_report', { p_request_id: 'q1', p_kind: 'expense', p_trip_id: 't1', p_target_id: 'e1' })
    expect(sendPush).toHaveBeenCalledExactlyOnceWith([H1, H2], { title: '有新的檢舉', body: '打開設定看看還有幾件沒處理。', url: '/settings' }, 5)
  })
  it.each(['already', 'received', 'updated'])('%s, and they were told within the hour: no second push', async status => {
    rpc.mockResolvedValue({ data: { status, tell: false }, error: null })
    expect(await report()).toEqual({ success: true })
    expect(background).not.toHaveBeenCalled()
  })
  it('nobody handles them: kept all the same, sent to nobody', async () => {
    vi.stubEnv('REPORT_HANDLERS', undefined)
    rpc.mockResolvedValue({ data: { status: 'received', tell: true }, error: null })
    expect(await report()).toEqual({ success: true })
    expect(sendPush).toHaveBeenCalledExactlyOnceWith([], expect.anything(), 5)
  })
  it.each(['NOT_MEMBER', 'TARGET_UNAVAILABLE'])('%s: says that it was not sent, without the code', async message => {
    rpc.mockResolvedValue({ data: null, error: { code: 'P0001', message } })
    expect(await report()).toEqual({ error: expect.stringMatching(/^找不到這項內容.*沒有送出。$/) })
    expect(background).not.toHaveBeenCalled()
  })
  it('my own: says so', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'OWN_CONTENT' } })
    expect(await report()).toEqual({ error: '這是你自己的內容，不能檢舉。' })
    expect(logged).not.toHaveBeenCalled()
  })
  it('a database without 0039, no answer, nonsense: never called sent', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' } })
    expect(await report()).toEqual({ error: '檢舉沒有送出，請稍後再試。' })
    rpc.mockResolvedValue({ data: null, error: { message: 'fetch failed' } })
    expect(await report()).toMatchObject({ unsure: true })
    for (const data of [null, {}, { status: 'x' }]) {
      rpc.mockResolvedValue({ data, error: null })
      expect(await report()).toMatchObject({ unsure: true })
    }
    expect(background).not.toHaveBeenCalled()
  })
  it('the app shows the same fixed words', () => expect(appMessage(reportReceivedPayload())).toEqual(reportReceivedPayload()))
})

describe('who handles them', () => {
  it('not set or empty: nobody, and nothing to log', () => {
    for (const value of [undefined, '', ' , ']) { vi.stubEnv('REPORT_HANDLERS', value); expect(reportHandlers()).toEqual([]) }
    expect(logged).not.toHaveBeenCalled()
  })
  it('one that is no id is left out; the log has one line and not the value', () => {
    vi.stubEnv('REPORT_HANDLERS', ` ${H1.toUpperCase()} ,someone@example.com,${H2}x,${H1},${H2}`)
    expect(reportHandlers()).toEqual([H1, H2])
    expect(logged).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(logged.mock.calls)).not.toMatch(/example|00000000/)
  })
})

describe('the number in the settings', () => {
  it('nobody else gets one, and the database is not even asked', async () => {
    expect(await reportsFor('00000000-0000-4000-8000-00000000000c')).toBeUndefined()
    vi.stubEnv('REPORT_HANDLERS', undefined)
    expect(await reportsFor(H1)).toBeUndefined()
    expect(adminRpc).not.toHaveBeenCalled()
  })
  it('how many, and how long the oldest one has been waiting', async () => {
    vi.useFakeTimers({ now: new Date('2027-01-03T12:30:00Z') })
    adminRpc.mockResolvedValue({ data: { waiting: 3, oldest: '2027-01-03T07:00:00+00:00' }, error: null })
    expect(await reportsFor(H1)).toEqual({ waiting: 3, hours: 5 })
    adminRpc.mockResolvedValue({ data: { waiting: 0, oldest: null }, error: null })
    expect(await reportsFor(H1)).toEqual({ waiting: 0, hours: null })
  })
  it('cannot be read: null, never none', async () => {
    for (const answer of [{ data: null, error: { code: 'XX000' } }, { data: null, error: null }, { data: { waiting: null, oldest: null }, error: null }]) {
      adminRpc.mockResolvedValue(answer)
      expect(await reportsFor(H1)).toBeNull()
    }
  })
  it('in words', () => {
    expect([null, { waiting: 0, hours: null }, { waiting: 1, hours: 0 }, { waiting: 2, hours: 47 }, { waiting: 2, hours: 50 }].map(waitingText)).toEqual([
      '現在讀不到有幾件檢舉，請稍後再看。', '沒有未處理的檢舉。', '未處理 1 件，最久的已經等了不到 1 小時。', '未處理 2 件，最久的已經等了 47 小時。', '未處理 2 件，最久的已經等了 2 天。',
    ])
  })
})
