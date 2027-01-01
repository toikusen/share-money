import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
vi.unmock('@/lib/hidden')
const { rpc, sendPush } = vi.hoisted(() => ({ rpc: vi.fn(), sendPush: vi.fn() }))
vi.mock('react', async original => ({ ...await original<typeof import('react')>(), cache: <F>(load: F) => load }))
vi.mock('next/cache', () => ({ revalidatePath: () => {} }))
vi.mock('next/navigation', () => ({ redirect: () => {} }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ rpc }) }))
vi.mock('@/lib/background', () => ({ inBackground: (task: (at: number) => unknown) => { void task(5) } }))
vi.mock('@/lib/push', () => ({ sendPushToUsers: sendPush }))

import { blockMemberAction, originalTextAction, showMemberAction, showReportedAction, unblockMemberAction } from '@/lib/actions/blocks'
import { mergeOfflineMemberAction, renameOfflineMemberAction } from '@/lib/actions/members'
import { blockedInLink, loadBlocked } from '@/lib/hidden'
import { isStandIn, nameSeen, nameToEdit, toHidden } from '@/lib/utils/hide'

const MOM = 'abcd0000-0000-4000-8000-000000000000'
const LIST = { blocked: [], members: [MOM], expenses: [], trips: [], entries: [] }
const answer = (over: Record<string, unknown>) => rpc.mockImplementation(async (name: string) => over[name] ?? { data: null, error: null })
const refused = (message: string) => ({ data: null, error: { code: 'P0001', message } })
beforeEach(() => { rpc.mockReset(); sendPush.mockReset(); vi.spyOn(console, 'error').mockImplementation(() => {}) })

describe('blocking', () => {
  it('reports with it, and tells who handles that only when the database says so', async () => {
    answer({ block_member: { data: { status: 'received', tell: true }, error: null } })
    expect(await blockMemberAction('q', 't', 'u')).toEqual({ success: true })
    expect(rpc).toHaveBeenCalledExactlyOnceWith('block_member', { p_request_id: 'q', p_trip_id: 't', p_user_id: 'u' })
    expect(sendPush).toHaveBeenCalledTimes(1)
    answer({ block_member: { data: { status: 'already' }, error: null } })
    expect(await blockMemberAction('q', 't', 'u')).toEqual({ success: true })
    expect(sendPush).toHaveBeenCalledTimes(1)
  })
  it('refused, or nonsense: never called done', async () => {
    answer({ block_member: refused('TARGET_UNAVAILABLE') })
    expect(await blockMemberAction('q', 't', 'u')).toEqual({ error: expect.stringContaining('沒有封鎖') })
    for (const data of [null, {}, { status: 'x' }]) {
      answer({ block_member: { data, error: null } })
      expect(await blockMemberAction('q', 't', 'u')).toMatchObject({ unsure: true })
    }
    answer({ unblock_member: { data: null, error: { code: 'XX000', message: 'x' } } })
    expect(await unblockMemberAction('u')).toHaveProperty('error')
  })
})

it('no longer hidden, one person: never asks to unblock them, and never calls a failure done', async () => {
  answer({})
  expect(await showMemberAction('u')).toEqual({ success: true })
  expect(rpc.mock.calls).toEqual([['show_member', { p_user_id: 'u' }]])
  answer({ show_member: { data: null, error: { code: 'XX000', message: 'x' } } })
  expect(await showMemberAction('u')).toHaveProperty('error')
})

it('no longer hidden, all that was reported: asks for nothing but that, and never calls a failure done', async () => {
  answer({})
  expect(await showReportedAction()).toEqual({ success: true })
  expect(rpc.mock.calls).toEqual([['show_reported']])
  answer({ show_reported: { data: null, error: { code: 'XX000', message: 'x' } } })
  expect(await showReportedAction()).toHaveProperty('error')
  answer({ show_reported: { data: null, error: { code: '', message: 'fetch failed' } } })
  expect(await showReportedAction()).toMatchObject({ unsure: true })
})

describe('the original', () => {
  it('only what the database gives, in words', async () => {
    answer({ original_text: { data: { title: '標題', note: '備註文', action: 'x' }, error: null } })
    expect(await originalTextAction('expense', 't', 'e')).toEqual({ lines: [{ label: '費用名稱', text: '標題' }, { label: '備註', text: '備註文' }] })
    answer({ original_text: { data: { changed: ['甲', '乙'] }, error: null } })
    expect(await originalTextAction('activity', 't', 'e')).toEqual({ lines: [{ label: '有改過的費用', text: '甲、乙' }] })
  })
  it('not theirs to read, or cannot be read: says so', async () => {
    answer({})
    expect(await originalTextAction('expense', 't', 'e')).toEqual({ error: expect.stringContaining('找不到') })
    answer({ original_text: refused('down') })
    expect(await originalTextAction('expense', 't', 'e')).toEqual({ error: expect.stringContaining('讀不到') })
  })
})

describe('what stands in for a name is never saved as one', () => {
  const stamp = { requestId: 'q', versions: { name: 1 }, earlier: [] }
  const standIn = nameSeen(toHidden(LIST), MOM, '媽媽')
  it('the form starts empty, and as before for everybody else', () => {
    expect(nameToEdit({ display_name: standIn, hidden: true })).toBe('')
    expect(nameToEdit({ display_name: '媽媽' })).toBe('媽媽')
  })
  it('sent all the same: refused before the database is asked', async () => {
    expect([standIn, ` ${standIn} `, '已收起的名字', '媽媽', '已封鎖的成員'].map(isStandIn)).toEqual([true, true, true, false, false])
    expect(await renameOfflineMemberAction(stamp, 't', MOM, standIn)).toEqual({ error: expect.stringContaining('沒有儲存') })
    expect(rpc).not.toHaveBeenCalled()
  })
  const conflict = { data: { status: 'conflict', versions: { name: 2 }, fields: ['name'], current: { name: '難聽' } }, error: null }
  it.each([['hidden', { data: LIST, error: null }], ['not known', { data: null, error: { message: 'down' } }]])('changed meanwhile, %s: the answer does not say the name', async (_, my_hidden) => {
    answer({ my_hidden, save_profile_name: conflict })
    expect(await renameOfflineMemberAction(stamp, 't', MOM, '奶奶')).toMatchObject({ changed: true, error: expect.not.stringContaining('難聽') })
  })
  it('the answer of a merge neither', async () => {
    answer({ my_hidden: { data: LIST, error: null }, merge_offline_member: { data: { offline_name: '難聽', already_done: true }, error: null } })
    const from = { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { exchange_rate: 1 }, error: null }) }) }) }
    const server = await import('@/lib/supabase/server')
    vi.spyOn(server, 'createClient').mockResolvedValue({ rpc, from: () => from } as never)
    expect(await mergeOfflineMemberAction('t', MOM, 'u', 'v', {}, 1)).toEqual({ offlineName: standIn })
  })
})

describe('whom I blocked', () => {
  it('the list for the settings, and how much was reported; cannot be read is not nothing', async () => {
    answer({ my_hidden: { data: { ...LIST, blocked: [{ id: 'bad', since: '2027-01-01' }], reported: 2 }, error: null } })
    expect(await loadBlocked()).toEqual({ people: [{ id: 'bad', since: '2027-01-01' }], reported: 2 })
    for (const my_hidden of [refused('down'), { data: null, error: null }, { data: LIST, error: null }]) { answer({ my_hidden }); expect(await loadBlocked()).toBeNull() }
  })
  it('in the ledger of a link: no answer is an error, not a no', async () => {
    answer({ blocked_in_link: { data: true, error: null } })
    expect(await blockedInLink('x')).toBe(true)
    for (const blocked_in_link of [refused('down'), { data: null, error: null }]) { answer({ blocked_in_link }); await expect(blockedInLink('x')).rejects.toBeTruthy() }
  })
})
