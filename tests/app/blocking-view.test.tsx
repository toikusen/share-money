import { renderToStaticMarkup as html } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({ blocked: false as boolean | Error, rpc: {} as Record<string, unknown>, sent: [] as unknown[][], pressed: false }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {}, replace() {} }), redirect: (to: string) => { throw new Error(to) } }))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/actions/members', () => ({}))
vi.mock('@/lib/write', async original => ({ ...await original<typeof import('@/lib/write')>(), write: async (...sent: unknown[]) => { db.sent.push(sent); return { success: true } } }))
vi.mock('@/lib/use-write', async original => {
  const real = await original<typeof import('@/lib/use-write')>()
  return { ...real, useWrite: () => (db.pressed ? { run: (send: () => unknown) => send(), busy: false, trouble: null, setTrouble() {} } : real.useWrite()) }
})
vi.mock('@/lib/hidden', () => ({ blockedInLink: async () => { if (db.blocked instanceof Error) throw db.blocked; return db.blocked } }))
vi.mock('@/lib/supabase/server', () => ({
  getAuthUser: async () => ({ id: 'me' }),
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'me' } } }) }, rpc: async (name: string) => ({ data: db.rpc[name], error: null }),
    from: () => ({ select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }) }),
  }),
}))

import ClaimPage from '@/app/(auth)/claim/[token]/page'
import JoinPage from '@/app/(auth)/join/[token]/page'
import { AboutMember } from '@/components/blocks/AboutMember'
import { BlockingExplained, HiddenThings, ShowingExplained, UnblockButton } from '@/components/blocks/Blocking'
import { ExpenseDetailModal } from '@/components/expenses/ExpenseDetailModal'
import { ActivityTimeline, type ActivityRow } from '@/components/trips/ActivityTimeline'
import { TripSettingsForms } from '@/components/trips/TripSettings'
import { loadAppClaim, loadAppJoin } from '@/lib/app-ledger'

const nothing = () => {}
const TOKEN = '11111111-0000-4000-8000-000000000001'

describe('a member', () => {
  const about = (more: object) => html(<AboutMember tripId="t" member={{ id: 'u', display_name: 'x', ...more }} onDone={nothing} />)
  it('can be blocked; hidden: the original; blocked: taken back', () => {
    expect(about({})).toContain('封鎖這位成員'); expect(about({})).not.toMatch(/看原文|解除封鎖/)
    expect(about({ hidden: true })).toMatch(/看原文.*不再收起.*封鎖這位成員/)
    expect(about({ hidden: true, blocked: true })).toMatch(/看原文.*解除封鎖/); expect(about({ hidden: true, blocked: true })).not.toMatch(/封鎖這位成員|不再收起/)
    expect(about({})).not.toContain('不再收起')
  })
  it('「不再收起」 never asks to unblock, as the page may be from before they were blocked', () => {
    const press = (reported: boolean) => (UnblockButton({ userId: 'u', about: 'x', reported }).props.children[0] as React.ReactElement<{ onClick: () => void }>).props.onClick()
    db.pressed = true
    try { press(true); press(false) } finally { db.pressed = false }
    expect(db.sent).toEqual([['showMember', 'u'], ['unblockMember', 'u']])
  })
  it('is told before what happens, the notices too', () => expect(html(<BlockingExplained />)).toMatch(/金額不會變.*不能再加入.*通知，都不會顯示名字和內容.*檢舉/))
})

it('whom I blocked, in the settings: no real name, and not read is not nobody', () => {
  expect(html(<HiddenThings hiding={{ people: [{ id: 'abcd1234', since: '2027-01-01T00:00:00Z' }], reported: 0 }} />)).toMatch(/已封鎖的成員 abcd.*看原文.*解除封鎖/)
  expect(html(<HiddenThings hiding={null} />)).toContain('讀不到'); expect(html(<HiddenThings hiding={{ people: [], reported: 0 }} />)).toContain('沒有封鎖')
})
it('what I reported, below it: how many, and only when there is something', () => {
  const shown = (reported: number) => html(<HiddenThings hiding={{ people: [], reported }} />)
  expect(shown(3)).toMatch(/沒有封鎖任何人.*檢舉後收起了 3 筆.*通知不會顯示名字和內容.*全部不再收起/)
  expect(shown(0)).not.toMatch(/檢舉|不再收起/)
  expect(html(<ShowingExplained />)).toMatch(/照原文顯示.*檢舉紀錄會留著.*已封鎖的人不受影響.*通知會恢復/)
})

describe('「看原文」 is there for what is hidden, and only then', () => {
  const expense = { id: 'e', title: 'x', amount: 1, currency: 'TWD' as const, paid_by: 'a', created_by: 'a', paid_at: '2027-01-01T00:00:00Z', note: null, kind: 'expense' as const, version: 1, payer: null, expense_splits: [] }
  const row = { id: 'r', actor_id: 'a', actor: null, created_at: '2027-01-01T00:00:00Z', action: 'expense.deleted', details: { title: 'x', amount: 1, currency: 'TWD' } } as unknown as ActivityRow
  it.each([
    ['an expense', (hidden: boolean) => <ExpenseDetailModal tripId="t" expense={{ ...expense, hidden }} members={[]} currentUserId="me" status={null} onEdit={null} canDelete={false} onClose={nothing} />],
    ['an entry', (hidden: boolean) => <ActivityTimeline tripId="t" me="me" nameOf={id => id} rows={[{ ...row, hidden }]} />],
    ['a ledger', (hidden: boolean) => <TripSettingsForms tripId="t" name="x" hidden={hidden} type="travel" startDate={null} endDate={null} isCreator={false} foreignCurrency={null} exchangeRate={null} rates={null} versions={{}} onSaved={nothing} onManagers={nothing} />],
  ])('%s', (_, view) => { expect(html(view(true))).toContain('看原文'); expect(html(view(false))).not.toContain('看原文') })
})

describe('before joining', () => {
  const WARNING = '這本帳本裡有你封鎖的人', props = { params: Promise.resolve({ token: TOKEN }), searchParams: Promise.resolve({}) }
  const guest = { offline_id: 'g', member_name: '媽媽', expense_count: 1 }
  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); db.rpc = { peek_trip_invite: [], peek_member_claim: [{ trip_name: '東京', member_name: '媽媽', expense_count: 1, current_name: null }] } })
  const pages: [string, () => Promise<React.ReactElement>][] = [['the invite', () => JoinPage(props)], ['the claim', () => ClaimPage(props)]]
  it.each(pages)('%s: says it when somebody blocked is in there', async (_, page) => {
    db.blocked = true; expect(html(await page())).toContain(WARNING)
    db.blocked = false; expect(html(await page())).not.toContain(WARNING)
  })
  it.each(pages)('%s: cannot be told, so there is nothing to confirm', async (_, page) => {
    db.blocked = new Error('down'); const text = html(await page())
    expect(text).toContain('暫時讀不到帳本'); expect(text).not.toContain('<form')
  })
  it('also where a name is picked or confirmed', async () => {
    db.blocked = true; db.rpc.peek_trip_invite = [guest]
    for (const as of [undefined, 'g']) expect(html(await JoinPage({ ...props, searchParams: Promise.resolve({ as }) }))).toContain(WARNING)
  })
  it('the app gets the same, or an error', async () => {
    db.blocked = true
    expect([await loadAppJoin(TOKEN), await loadAppClaim(TOKEN)].map(x => x?.blocked)).toEqual([true, true])
    db.blocked = new Error('down')
    for (const load of [loadAppJoin, loadAppClaim]) await expect(load(TOKEN)).rejects.toThrow('down')
  })
})
