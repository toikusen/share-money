import { beforeEach, describe, expect, it, vi } from 'vitest'

const { rpc, getUser } = vi.hoisted(() => ({ rpc: vi.fn(), getUser: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/background', () => ({ inBackground: vi.fn() }))
vi.mock('@/lib/push', () => ({ sendPushToUsers: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser }, rpc }) }))

import { renameOfflineMemberAction, setTripManagerAction } from '@/lib/actions/members'
import { deletePaymentAccountAction, updateDisplayNameAction, upsertPaymentAccountAction } from '@/lib/actions/profile'
import { updateExchangeRateAction, updateTripCurrencyAction, updateTripInfoAction } from '@/lib/actions/trips'
import { newAttempt } from '@/lib/use-attempt'
import type { Stamp } from '@/lib/utils/setting'
import { fieldsToSend, readTripInfo, type TripInfo } from '@/lib/utils/trip-info'

const form = (values: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(values)) f.set(k, v); return f }
const stampOf = (setting: string): Stamp => ({ requestId: 'q2', versions: { [setting]: 3 }, earlier: ['q1'] })
const info = form({ name: '東京', type: 'travel', date_mode: 'single', start_date: '2026-01-01' })
const account = form({ bank_code: '700', account_number: '123456', account_holder: '' })
const ledger = { name: '大阪', type: 'dining', start: null, end: null, currency: 'JPY', rate: 0.21, has_expenses: false }

/** Every setting: its action, the function it calls with what, and what a blocked one reads */
const ALL: [string, string, (stamp: Stamp) => Promise<object>, string, object, unknown, string[]][] = [
  ['rate', 'rate', s => updateExchangeRateAction(s, 't1', 'JPY', 0.3), 'save_trip_rate', { p_trip_id: 't1', p_currency: 'JPY', p_rate: 0.3 }, ledger, ['匯率剛剛被改過', '現在是 1 JPY = 0.21 TWD', '再按一次「更新匯率」']],
  ['currency', 'rate', s => updateTripCurrencyAction(s, 't1', 'USD', 32, '開啟'), 'save_trip_currency', { p_trip_id: 't1', p_currency: 'USD', p_rate: 32 }, ledger, ['現在是 1 JPY = 0.21 TWD', '再按一次「開啟」']],
  ['name', 'name', s => updateTripInfoAction(s, 't1', ['name'], info), 'save_trip_info', { p_trip_id: 't1', p_changes: { name: '東京' } }, ledger, ['帳本的名稱剛剛被改過', '現在是「大阪」']],
  ['type', 'type', s => updateTripInfoAction(s, 't1', ['type'], info), 'save_trip_info', { p_changes: { type: 'travel' } }, ledger, ['現在是「聚餐」']],
  ['dates', 'dates', s => updateTripInfoAction(s, 't1', ['dates'], info), 'save_trip_info', { p_changes: { dates: { start: '2026-01-01', end: '2026-01-01' } } }, ledger, ['帳本的日期', '現在是「不指定」']],
  ['manager', 'manager', s => setTripManagerAction(s, 't1', 'mei', true), 'save_trip_manager', { p_trip_id: 't1', p_user_id: 'mei', p_manager: true }, { manager: false }, ['現在是一般成員，所以這次沒有變更', '還是要設成管理者的話']],
  ['guest', 'name', s => renameOfflineMemberAction(s, 't1', 'dad', '爸爸'), 'save_profile_name', { p_user_id: 'dad', p_name: '爸爸' }, { name: '老爸' }, ['現在是「老爸」', '再按一次「儲存名字」']],
  ['me', 'name', s => updateDisplayNameAction(s, 'me', form({ display_name: ' 小華 ' })), 'save_profile_name', { p_user_id: 'me', p_name: '小華' }, { name: '阿華' }, ['現在是「阿華」']],
  ['account', 'payment', s => upsertPaymentAccountAction(s, 'me', account), 'save_payment_account', { p_account: { bank_code: '700', account_number: '123456', account_holder: null } }, { bank_code: '808', account_number: '999999', account_holder: '林' }, ['現在是 808', '999999（林）', '還沒有存進去']],
  ['no account', 'payment', s => upsertPaymentAccountAction(s, 'me', account), 'save_payment_account', {}, null, ['現在沒有收款帳戶']],
  ['deletion', 'payment', s => deletePaymentAccountAction(s, 'me'), 'drop_payment_account', {}, { bank_code: '808', account_number: '999999', account_holder: null }, ['999999，所以沒有刪除', '再按一次「刪除帳戶」']],
]
const says = (data: unknown) => rpc.mockResolvedValue({ data, error: null })

beforeEach(() => {
  rpc.mockReset()
  getUser.mockReset().mockResolvedValue({ data: { user: { id: 'me' } }, error: null })
})

describe.each(ALL)('%s', (_, setting, act, name, params, current, words) => {
  const stamp = stampOf(setting), versions = { [setting]: 9 }
  it('says where it started and what the form sent before', async () => {
    says({ status: 'saved', versions })
    expect(await act(stamp)).toEqual({ success: true, versions })
    expect(rpc).toHaveBeenCalledWith(name, expect.objectContaining({ p_request_id: 'q2', p_versions: { [setting]: 3 }, p_earlier: ['q1'], ...params }))
  })
  it('sent again: done', async () => {
    says({ status: 'already_done', versions })
    expect(await act(stamp)).toEqual({ success: true, versions })
  })
  it('blocked: what it is now, how to go on, where to start from', async () => {
    says({ status: 'conflict', fields: [setting], versions, was_saved: false, current })
    const reply = await act(stamp) as { error: string }
    expect(reply).toEqual({ changed: true, versions, error: expect.stringContaining('也可能是你先前送出的那次') })
    for (const word of words) expect(reply.error).toContain(word)
    says({ status: 'conflict', fields: [setting], versions, was_saved: true, current })
    expect(await act(stamp)).toMatchObject({ error: expect.stringMatching(/^你先前送出的已經存好，之後.+又被改過/) })
  })
  it.each([[undefined], [null], ['t1'], [{}], [{ ...stamp, requestId: '' }], [{ ...stamp, versions: undefined }], [{ ...stamp, versions: {} }], [{ ...stamp, versions: { [setting]: null } }], [{ ...stamp, versions: { [setting]: '3' } }]])('from an old page (%o): nothing is sent', async missing => {
    expect(await act(missing as never)).toEqual({ error: expect.stringContaining('沒有存') })
    expect(rpc).not.toHaveBeenCalled()
  })
  it.each([[null], [{}], [{ status: 'saved' }], [{ status: 'conflict', versions }], [{ status: 'other', versions }], ['saved']])('answered with %o: nobody knows', async data => {
    says(data)
    expect(await act(stamp)).toMatchObject({ unsure: true })
  })
  it('a database without 0036: an error, not a success and not a maybe', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: `function ${name} does not exist`, code: 'PGRST202' } })
    expect(await act(stamp)).toEqual({ error: expect.any(String) })
  })
})

describe('the rate and the currency it is for', () => {
  const versions = { rate: 9 }
  it('another currency by now: pressing again would not help, so it starts over', async () => {
    says({ status: 'conflict', fields: ['rate'], versions, current: { ...ledger, currency: 'KRW' } })
    expect(await updateExchangeRateAction(stampOf('rate'), 't1', 'JPY', 0.3)).toEqual({ changed: true, error: expect.stringContaining('你填的是 1 JPY 的匯率，沒有存。請關閉後重新打開') })
    says({ status: 'conflict', fields: ['rate'], versions, current: { ...ledger, has_expenses: true } })
    expect(await updateTripCurrencyAction(stampOf('rate'), 't1', 'USD', 32, '開啟')).toEqual({ changed: true, error: expect.stringContaining('不能再換幣別') })
    says({ status: 'conflict', fields: ['rate'], versions, current: { ...ledger, has_expenses: true } })
    expect(await updateTripCurrencyAction(stampOf('rate'), 't1', 'JPY', 0.3, '開啟')).toMatchObject({ versions })
  })
  it.each([[0], [-1], [NaN]])('%d is no rate', async rate => {
    expect(await updateExchangeRateAction(stampOf('rate'), 't1', 'JPY', rate)).toEqual({ error: '匯率必須大於 0' })
    expect(rpc).not.toHaveBeenCalled()
  })
})

it('a form of somebody who is not signed in any more here', async () => {
  for (const act of [updateDisplayNameAction, upsertPaymentAccountAction, deletePaymentAccountAction]) {
    expect(await act(stampOf('payment'), 'other', account)).toEqual({ error: expect.stringContaining('登入的帳號換了') })
  }
  expect(rpc).not.toHaveBeenCalled()
})

it.each([[undefined], [[]], [['rate']], ['name']])('no known fields (%o): nothing is sent', async fields => {
  expect(await updateTripInfoAction(stampOf('name'), 't1', fields as never, info)).toEqual({ error: expect.stringContaining('沒有存') })
  expect(rpc).not.toHaveBeenCalled()
})

describe('what a form sends', () => {
  const stamps: Stamp[] = []
  const post = (reply: object) => async (stamp: Stamp) => { stamps.push(stamp); return reply }
  beforeEach(() => { stamps.length = 0 })
  const unsure = { error: '?', unsure: true }

  it('keeps its number for the same content, and names the earlier ones', async () => {
    const attempt = newAttempt({ rate: 3 })
    await attempt(0.3, post(unsure)); await attempt(0.3, post(unsure)); await attempt(0.2, post(unsure)); await attempt(0.3, post(unsure))
    const [a, again, b, c] = stamps
    expect(again).toEqual(a)
    expect(a).toMatchObject({ versions: { rate: 3 }, earlier: [] })
    expect(b.earlier).toEqual([a.requestId])
    expect(c.earlier).toEqual([a.requestId, b.requestId])
    expect(new Set([a, b, c].map(s => s.requestId)).size).toBe(3)
  })
  it('blocked or saved: starts from the versions in the answer, with a new number', async () => {
    const attempt = newAttempt({ name: 3, dates: 4 })
    await attempt('x', post({ error: '', changed: true, versions: { name: 7 } })); await attempt('x', post({ success: true, versions: { name: 8 } })); await attempt('x', post(unsure))
    expect(stamps.map(s => s.versions)).toEqual([{ name: 3, dates: 4 }, { name: 7, dates: 4 }, { name: 8, dates: 4 }])
    expect(new Set(stamps.map(s => s.requestId)).size).toBe(3)
  })

  const opened: TripInfo = { name: '東京', type: 'travel', dates: { start: null, end: null } }
  it('only the fields that changed, or were sent before; all when none did', () => {
    expect(fieldsToSend(opened, { ...opened, name: '大阪' }, new Set())).toEqual(['name'])
    expect(fieldsToSend(opened, { ...opened, dates: { start: '2026-01-01', end: null } }, new Set(['name']))).toEqual(['name', 'dates'])
    expect(fieldsToSend(opened, opened, new Set())).toEqual(['name', 'type', 'dates'])
  })
  it('reads the dates by their mode', () => {
    const dates = (mode: string) => readTripInfo(form({ name: ' a ', type: 'other', date_mode: mode, start_date: '2026-01-01', end_date: '2026-01-05' })).dates
    expect([dates('single'), dates('range'), dates('none')]).toEqual([{ start: '2026-01-01', end: '2026-01-01' }, { start: '2026-01-01', end: '2026-01-05' }, { start: null, end: null }])
  })
})
