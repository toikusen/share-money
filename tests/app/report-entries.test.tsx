import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {}, push: () => {} }) }))

import { ExpenseDetailModal } from '@/components/expenses/ExpenseDetailModal'
import { ActivityTimeline, type ActivityRow } from '@/components/trips/ActivityTimeline'
import { BoundMember } from '@/components/trips/BoundMember'
import { TripMembers } from '@/components/trips/TripMembers'
import { TripSettingsForms } from '@/components/trips/TripSettings'

const nothing = () => {}
const buttons = (markup: string) => [...markup.matchAll(/<button[^>]*?(?:aria-label="([^"]*)")?[^>]*>(.*?)<\/button>/g)].map(([tag, , inner]) => /aria-label="([^"]*)"/.exec(tag.slice(0, tag.indexOf('>')))?.[1] ?? inner.replace(/<[^>]+>/g, ''))
const reports = (element: React.ReactElement) => buttons(renderToStaticMarkup(element)).filter(name => name.includes('檢舉'))

describe('what others wrote can be reported, and my own cannot', () => {
  const expense = (created_by: string, kind: 'expense' | 'settlement' = 'expense') => (
    <ExpenseDetailModal tripId="t" currentUserId="me" status={null} onEdit={null} canDelete={false} onClose={nothing}
      members={[{ id: 'me', display_name: '我', created_at: '' }, { id: 'mei', display_name: '小美', created_at: '' }]}
      expense={{ id: 'e', title: '拉麵', amount: 10, currency: 'TWD', paid_by: 'mei', created_by, paid_at: '2026-01-01T00:00:00Z', note: null, kind, version: 1, payer: null, expense_splits: [{ user_id: 'me', amount: 10, approval_status: 'approved' }] }} />
  )
  it('an expense', () => {
    expect(reports(expense('mei'))).toEqual(['檢舉這筆費用'])
    expect(reports(expense('mei', 'settlement'))).toEqual(['檢舉這筆還款'])
    expect(reports(expense('me'))).toEqual([])
  })
  it('an entry of the activity', () => {
    const row = (id: string, actor_id: string, title: string) => ({ id, actor_id, actor: { display_name: actor_id }, created_at: '2026-01-01T00:00:00Z', action: 'expense.deleted', details: { title, amount: 1, currency: 'TWD' } }) as unknown as ActivityRow
    const found = reports(<ActivityTimeline tripId="t" me="me" nameOf={id => id} rows={[row('1', 'me', '拉麵'), row('2', 'mei', '壽司')]} />)
    expect(found).toEqual([expect.stringMatching(/^檢舉這筆紀錄：.*壽司/)])
  })
  it('the name of a ledger, also when there is nothing else to set', () => {
    const forms = (isCreator: boolean) => <TripSettingsForms tripId="t" name="東京" type="travel" startDate={null} endDate={null} isCreator={isCreator} foreignCurrency={null} exchangeRate={null} rates={null} versions={{}} onSaved={nothing} onManagers={nothing} />
    expect(reports(forms(false))).toEqual(['檢舉這本帳本的名稱'])
    expect(reports(forms(true))).toEqual([])
  })
  it('a member: everybody but me and deleted accounts opens', () => {
    const member = (id: string, more = {}) => ({ id, display_name: id, offline_trip_id: null, deleted_at: null, ...more })
    const page = <TripMembers tripId="t" currentUserId="me" creatorId="me" inviteUrl="" canManage={false} pendingReceivers={[]} bindings={[]} share={async () => true}
      members={[member('me'), member('mei'), member('mom', { offline_trip_id: 't' }), member('gone', { deleted_at: '2026-01-01' })]} />
    const open = buttons(renderToStaticMarkup(page))
    expect(open.some(name => name.endsWith('mei'))).toBe(true)
    expect(open).toContain('mom（臨時成員）')
    expect(open.some(name => name.endsWith('gone') || name.includes('（你）'))).toBe(false)
  })
  it('somebody who took over an offline member', () => {
    const card = (self: boolean) => <BoundMember tripId="t" member={{ id: 'mei', name: '小美' }} binding={{ user_id: 'mei', offline_name: '媽媽', merged: false }} self={self} isCreator blocked={null} onClose={nothing} />
    expect(reports(card(false))).toEqual(['檢舉這位成員'])
    expect(buttons(renderToStaticMarkup(card(false)))).toContain('封鎖這位成員')
    expect(reports(card(true))).toEqual([])
  })
})
