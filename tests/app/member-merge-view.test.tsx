import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }) }))
vi.mock('@/lib/actions/members', () => ({}))

import { MergeReview } from '@/components/trips/MergeMember'
import { BoundMember, UndoSummary } from '@/components/trips/BoundMember'
import type { MergePreview, MergeReviewData } from '@/lib/utils/member-merge'
import { mergeAmounts, type Asked } from '@/lib/utils/merge-amounts'
import type { LedgerRecord } from '@/lib/utils/settlement-view'

const text = (node: React.ReactNode) => renderToStaticMarkup(node)
  .replace(/<span aria-hidden="true"[^>]*><span[^>]*>.<\/span><\/span>/gu, '').replace(/<[^>]+>/g, '').replace(/\s+/g, '')
const share = (user_id: string, before: number, resplit: number, add: number) => ({ user_id, before, resplit, add })
const asked = (amount: number): Asked => ({ asked: amount, left: amount, sent: 0, received: 0 })
const person = (userId: string, before: number, after: number) => ({ userId, before: asked(before), after: asked(after) })
const amounts = (...people: ReturnType<typeof person>[]) => ({ people, absorbed: asked(0), rateMissing: false })
const base: MergeReviewData = {
  version: 'v', choices: { e1: 'resplit' }, settlements: [], expense_count: 1,
  expenses: [{
    expense_id: 'e1', title: '晚餐', amount: 300, currency: 'TWD', paid_by: 'me', paid_at: '2026-07-01T04:00:00Z', counted: true, is_equal: true,
    shares: [share('me', 100, 150, 100), share('dad', 100, 0, 0), share('wang', 100, 150, 200)],
  }],
  exchangeRate: null,
  amounts: { ...amounts(person('wang', -100, -150), person('me', 200, 150), person('mei', 0, 0)), absorbed: asked(-100) },
}
const view = (patch: Partial<MergeReviewData> = {}, currentUserId = 'me', offlineName = '爸爸') => text(
  <MergeReview preview={{ ...base, ...patch }} state={{ picked: {}, loading: false }} offline={{ id: 'dad', name: offlineName }}
    target={{ id: 'wang', name: '王大明', boundTo: null }} members={[['me', '林小華'], ['dad', offlineName], ['wang', '王大明'], ['mei', '張小美']].map(([id, name]) => ({ id, name }))}
    currentUserId={currentUserId} disabled={false} onChoose={() => {}} />)

describe('MergeReview', () => {
  it('answers who, which records and whose money, in that order', () => {
    const t = view()
    const at = ['合併後只剩王大明一個人', '1筆帳把「爸爸」和王大明重複算了兩個人', '1筆：重算成少一個人', '誰的錢會變', '原本要付NT$100→之後要付NT$150', '原本要收NT$200→之後要收NT$150', '其他1人不變'].map(s => t.indexOf(s))
    expect(at.every(i => i >= 0)).toBe(true)
    expect(at).toEqual([...at].sort((a, b) => a - b))
    expect(t).toContain('「爸爸」原本要付NT$100，也併進來了')
    expect(t).not.toContain('淨額')
  })
  it('says so when nothing was counted twice and nobody changes', () => {
    const t = view({ expenses: [], choices: {}, expense_count: 2, amounts: amounts(person('wang', 0, 0)) })
    expect(t).toContain('沒有重複算的帳')
    expect(t).toContain('有關的2筆帳')
    expect(t).toContain('每個人要付、要收的金額都不變')
  })
  it('does not claim that someone who joined meanwhile has left', () => {
    const t = view({ amounts: amounts(person('new', -10, -20)) })
    expect(t).toContain('其他成員原本要付NT$10')
    expect(t).not.toContain('已離開')
  })
  it('names each repayment that counts as confirmed by the account from then on', () => {
    const repay = { expense_id: 's1', amount: 1000, currency: 'TWD' as const, from_user: 'me', to_user: 'dad', status: 'approved' as const, becomes_self: false, becomes_locked: true }
    const t = view({ settlements: [repay, { ...repay, expense_id: 's2', amount: 7, becomes_locked: false }] })
    expect(t).toContain('有關的1筆還款，合併後會算成王大明的，直接當作已確認')
    expect(t).toContain('你還給王大明NT$1,000')
    expect(t).not.toContain('NT$7')
    expect(view()).not.toContain('還款')
  })
  describe('a repayment between the two people who become one', () => {
    const self = (patch: Partial<MergePreview['settlements'][number]> = {}) => ({
      expense_id: 's1', amount: 500, currency: 'TWD' as const, from_user: 'dad', to_user: 'wang',
      status: 'approved' as const, becomes_self: true, becomes_locked: true, ...patch,
    })
    const cancels = '合併後會變成自己還自己，互相抵銷，也不能再刪除'

    it('says who paid whom when the 臨時成員 paid me', () => {
      const t = view({ settlements: [self()] }, 'wang')
      expect(t).toContain(`你和「爸爸」之間的1筆還款，${cancels}`)
      expect(t).toContain('「爸爸」還給你NT$500')
      expect(t).not.toContain('你還給你')
      expect(t).not.toContain('合併後會算成')
    })
    it('says who paid whom when I paid the 臨時成員', () => {
      const t = view({ settlements: [self({ from_user: 'wang', to_user: 'dad' })] }, 'wang')
      expect(t).toContain('你還給「爸爸」NT$500')
      expect(t).toContain(cancels)
      expect(t).not.toContain('你還給你')
    })
    it('reads well when neither of them is me, next to a repayment with someone else', () => {
      const t = view({ settlements: [self(), self({ expense_id: 's2', amount: 80, from_user: 'mei', to_user: 'dad', becomes_self: false })] })
      expect(t).toContain(`王大明和「爸爸」之間的1筆還款，${cancels}`)
      expect(t).toContain('「爸爸」還給王大明NT$500')
      expect(t).not.toContain('王大明還給王大明')
      expect(t).toContain('有關的1筆還款，合併後會算成王大明的')
      expect(t).toContain('張小美還給王大明NT$80')
    })
    it('is not mentioned when there is none', () => {
      const t = view({ settlements: [self({ from_user: 'mei', to_user: 'dad', becomes_self: false })] }, 'wang')
      expect(t).toContain('張小美還給你NT$500')
      expect(t).not.toMatch(/自己還自己|抵銷/)
    })
    it('never says an unconfirmed or refused one cancels out: it was not counted', () => {
      const waiting = view({ settlements: [self({ status: 'pending', becomes_locked: false })] }, 'wang')
      expect(waiting).toContain('你和「爸爸」之間有1筆還款還沒確認，本來就沒算進來')
      expect(waiting).toContain('還是會等你確認')
      expect(waiting).toContain('確不確認都不影響任何人的欠款')
      expect(waiting).toContain('「爸爸」還給你NT$500')
      const refused = view({ settlements: [self({ status: 'rejected', becomes_locked: false })] }, 'wang')
      expect(refused).toContain('你和「爸爸」之間有1筆還款被拒絕過，本來就沒算進來')
      expect(refused).toContain('「爸爸」還給你NT$500')
      for (const t of [waiting, refused]) expect(t).not.toMatch(/抵銷|不能再刪除/)
    })
    describe('whole amounts can still move by a dollar', () => {
      // wang and dad repaid each other, mei paid 0.60 for wang: nobody is asked for it until wang is one person
      const row = (id: string, kind: 'expense' | 'settlement', paid_by: string, user_id: string, amount: number, approval_status: 'approved' | 'pending' | 'rejected' = 'approved'): LedgerRecord => ({
        id, kind, paid_by, amount, currency: 'TWD', title: id, paid_at: '2026-07-01T04:00:00Z', created_at: id, expense_splits: [{ expense_id: id, user_id, amount, approval_status }],
      })
      const debt = [row('1', 'expense', 'mei', 'wang', 0.6), row('2', 'expense', 'me', 'x', 70)]
      const after = (records: LedgerRecord[]) => ({
        expenses: [], choices: {}, amounts: mergeAmounts({ records, memberIds: ['me', 'dad', 'wang', 'mei', 'x'], exchangeRate: null, offlineId: 'dad', userId: 'wang', preview: { expenses: [], choices: {} } }),
      })
      const both = [row('3', 'settlement', 'wang', 'dad', 100), row('4', 'settlement', 'dad', 'wang', 100)]

      it('who that is, and by how much; not that it may happen', () => {
        const t = view({ ...after([...debt, ...both]), settlements: [self()] })
        expect(t).toContain('張小美原本不用付也不用收→之後要收NT$1')
        expect(t).toContain('王大明原本不用付也不用收→之後要付NT$1')
        expect(t).toContain('其他2人不變。')
        expect(t).not.toMatch(/取整數|可能會差|不影響任何人/)
      })
      it('one that waits between the two is on the page before the merge, and on it no more', () => {
        const t = view(after([debt[1], row('3', 'settlement', 'dad', 'wang', 100, 'pending')]))
        expect(t).toContain('王大明原本不用付也不用收（收到的NT$100等確認，確認後會重新計算）→之後不用付也不用收')
        expect(t).toContain('其他3人不變。')
      })
      it.each([
        ['no repayment', []],
        ['only a refused one between the two', [row('3', 'settlement', 'dad', 'wang', 100, 'rejected')]],
      ])('nobody changes: %s', (_, more) => {
        const t = view({ ...after([debt[1], ...more]) })
        expect(t).toContain('每個人要付、要收的金額都不變。')
        expect(t).not.toContain('取整數')
      })
    })
    it('tells the two apart when they share a name, in both directions', () => {
      const both = [self(), self({ expense_id: 's2', amount: 70, from_user: 'wang', to_user: 'dad' })]
      const other = view({ settlements: both }, 'me', '王大明')
      expect(other).toContain('「王大明」還給王大明NT$500')
      expect(other).toContain('王大明還給「王大明」NT$70')
      const me = view({ settlements: both }, 'wang', '王大明')
      expect(me).toContain('「王大明」還給你NT$500')
      expect(me).toContain('你還給「王大明」NT$70')
    })
    it.each([['missing', undefined], ['null', null], ['unknown', 'disputed']])('still lists one whose state is %s, without a claim about balances', (_, status) => {
      for (const becomes_locked of [true, false]) {
        const t = view({ settlements: [self({ status: status as never, becomes_locked })] }, 'wang')
        expect(t).toContain('你和「爸爸」之間有1筆還款，合併後會變成自己還自己。原本是：')
        expect(t).toContain('「爸爸」還給你NT$500')
        expect(t).not.toMatch(/抵銷|不影響|不能再刪除/)
      }
    })
    it('keeps each amount in its own currency', () => {
      const t = view({ settlements: [self(), self({ expense_id: 's2', amount: 1200, currency: 'JPY', from_user: 'wang', to_user: 'dad' }), self({ expense_id: 's3', amount: 12.5, currency: 'USD' })] }, 'wang')
      expect(t).toContain('之間的3筆還款')
      expect(t).toMatch(/「爸爸」還給你NT\$500.*你還給「爸爸」¥1,200.*「爸爸」還給你\$12\.50/)
    })
  })
  it('warns that foreign amounts are counted 1:1, only then', () => {
    expect(view({ amounts: { ...base.amounts, rateMissing: true } })).toContain('匯率沒有填好')
    expect(view()).not.toContain('匯率')
  })
  it('warns about someone who was settled', () => {
    expect(view({ amounts: amounts(person('mei', 0, -50)) })).toContain('張小美原本已經結清，合併後會再出現差額')
    expect(view({ amounts: amounts(person('wang', 0, -50)) })).toContain('王大明自己原本不用付也不用收，接了「爸爸」的帳以後會有差額')
    expect(view()).not.toMatch(/注意/)
  })
})

describe('BoundMember', () => {
  const card = (binding: { merged: boolean; can_undo?: boolean }, props: { isCreator?: boolean; blocked?: string | null } = {}) => text(
    <BoundMember tripId="t1" member={{ id: 'wang', name: '王大明' }} self={false} isCreator blocked={null} onClose={() => {}} {...props} binding={{ user_id: 'wang', offline_name: '爸爸', ...binding }} />)
  it('offers to undo a merge that can be undone', () => {
    const t = card({ merged: true, can_undo: true })
    expect(t).toContain('復原合併')
    expect(t).not.toContain('無法自動解除')
  })
  it('explains a merge that cannot be undone, or when that is unknown', () => {
    for (const t of [card({ merged: true, can_undo: false }), card({ merged: true })]) {
      expect(t).toContain('這次綁定是合併，無法自動解除')
      expect(t).not.toContain('復原合併')
    }
  })
  it('still releases a member bound on joining', () => {
    expect(card({ merged: false, can_undo: true })).toContain('解除綁定')
  })
  it('tells a manager why not, and only a manager, and only when releasing', () => {
    const release = { merged: false, can_undo: true }
    const t = card(release, { isCreator: false, blocked: '原因' })
    expect(t).toContain('原因')
    expect(t).not.toContain('解除綁定')
    expect(t).not.toContain('無法自動解除')
    expect(card(release, { isCreator: false, blocked: null })).toContain('解除綁定')
    expect(card(release, { isCreator: true, blocked: '原因' })).toContain('解除綁定')
    expect(card({ merged: true, can_undo: true }, { isCreator: false, blocked: '原因' })).toContain('復原合併')
  })
})

describe('UndoSummary', () => {
  it('lists edited records and counts deleted ones', () => {
    const t = text(<UndoSummary offlineName="爸爸" who="王大明" result={{ merged: true, restored: 3, changed: [{ expense_id: 'e', title: '車票' }], deleted: 2 }} />)
    expect(t).toMatch(/3筆帳回到合併前.*這1筆合併後有人改過，所以沒有動.*車票.*2筆已經被刪除/)
  })
})
