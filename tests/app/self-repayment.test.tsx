import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ActivityEvent, ApprovalStatus, Currency } from '@/types/database'

/**
 * After a 臨時成員 is merged into an account, a repayment between the two has
 * one person on both sides. Every place that names both sides says so.
 */
const db = vi.hoisted(() => ({ rows: [] as unknown[] }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }) }))
vi.mock('@/lib/supabase/server', () => ({
  getAuthUser: async () => ({ id: 'me' }),
  createClient: async () => ({
    from: () => {
      const query = { select: () => query, eq: () => query, order: () => query, then: (ok: (r: unknown) => unknown) => Promise.resolve({ data: db.rows, count: db.rows.length, error: null }).then(ok) }
      return query
    },
  }),
}))

import { CalculationSection, PaymentHistorySection } from '@/components/balance/SettlementDetails'
import { ExpenseDetailModal } from '@/components/expenses/ExpenseDetailModal'
import { ExpenseList, type ExpenseDisplayRow } from '@/components/expenses/ExpenseList'
import { PendingSettlementList } from '@/components/review/PendingSettlementList'
import { recordDeletedNotices, type NoticeRecord } from '@/lib/notify'
import { getPendingSettlements } from '@/lib/reviews'
import { formatActivityText } from '@/lib/utils/activity'
import { settlementLine } from '@/lib/utils/settlement-line'
import { buildSettlementView, type LedgerRecord } from '@/lib/utils/settlement-view'

// wang and wang2 are two people with the same name
const NAMES: Record<string, string> = { me: '林小華', wang: '王大明', wang2: '王大明', mei: '張小美' }
const nameOf = (id: string) => NAMES[id] ?? '未知成員'
const members = Object.entries(NAMES).map(([id, display_name]) => ({ id, display_name, created_at: '2026-01-01T00:00:00Z' }))
const personOf = (id: string) => ({ id, name: nameOf(id), guest: false, self: id === 'me', photo: null })
const text = (node: React.ReactNode) => renderToStaticMarkup(node).replace(/<[^>]+>/g, '').replace(/\s+/g, '')

let seq = 0
type Row = ExpenseDisplayRow & LedgerRecord & NoticeRecord
function record(kind: 'expense' | 'settlement', from: string, shares: Record<string, number>, status = 'approved' as ApprovalStatus, currency: Currency = 'TWD'): Row {
  const id = `r${++seq}`
  return {
    id, kind, currency, trip_id: 't1', title: kind === 'expense' ? '晚餐' : '還款', paid_by: from, created_by: 'me', note: null, version: 1,
    amount: Object.values(shares).reduce((a, b) => a + b, 0), paid_at: '2026-07-01T04:00:00Z', created_at: new Date(seq * 1000).toISOString(),
    payer: members.find(m => m.id === from) ?? null,
    expense_splits: Object.entries(shares).map(([user_id, amount]) => ({ expense_id: id, user_id, amount, approval_status: status })),
  }
}
const repay = (from: string, to: string, status?: ApprovalStatus, currency?: Currency) => record('settlement', from, { [to]: 500 }, status, currency)
const viewOf = (records: LedgerRecord[], meId = 'me') =>
  buildSettlementView({ records, memberIds: Object.keys(NAMES), meId, foreignCurrency: 'JPY', exchangeRate: 0.2 })

const list = (r: Row) => text(<ExpenseList tripId="t1" expenses={[r]} members={members} currentUserId="me" exchangeRate={0.2} foreignCurrency="JPY" startDate={null} endDate={null} />)
const details = (r: Row) => text(<ExpenseDetailModal tripId="t1" expense={r} members={members} currentUserId="me" status={null} onEdit={null} canDelete={false} onClose={() => {}} />)
const history = (r: Row) => text(<PaymentHistorySection payments={viewOf([r]).payments} personOf={personOf} />)
const calculation = (r: Row) => {
  const v = viewOf([r])
  return text(<CalculationSection breakdowns={v.breakdowns} payments={v.payments} totalSpendTWD={0} personOf={personOf} foreignCurrency={null} exchangeRate={1} />)
}

const BECAME = '合併成員後變成自己還自己'
const NOTES: Record<string, string> = {
  approved: `${BECAME}，不影響欠款`,
  pending: `${BECAME}，確不確認都不影響欠款`,
  rejected: `${BECAME}，不影響欠款`,
}
const STATUSES = ['approved', 'pending', 'rejected'] as const
const sides = [['me', '你'], ['wang', '王大明']] as const
const both = sides.flatMap(([id, name]) => STATUSES.map(status => [id, status, name] as const))

describe.each(both)('%s to themselves, %s', (id, status, name) => {
  it.each(['TWD', 'JPY'] as const)('ledger row, details and payment history, %s', currency => {
    const money = currency === 'TWD' ? 'NT$500' : '¥500'
    const r = repay(id, id, status, currency)
    for (const shown of [list(r), details(r), history(r)]) {
      expect(shown).toContain(`${name}還給自己`)
      expect(shown).toContain(NOTES[status])
      expect(shown).toContain(money)
      expect(shown).not.toContain(`還給${name}`)
    }
    expect(history(r)).not.toContain('對方')
  })
  it('is only among the confirmed repayments when it is', () => {
    const shown = calculation(repay(id, id, status))
    if (status !== 'approved') expect(shown).not.toContain('還給')
    else expect(shown).toContain(`${name}還給自己NT$500${NOTES.approved}`)
    expect(shown).not.toContain(`付給${name}`)
  })
  it('the notice of its deletion', () => {
    const people = new Map(members.map(m => [m.id, { name: m.display_name, reachable: true }]))
    const notices = recordDeletedNotices('mei', repay(id, id, status), people)
    expect(notices.map(n => [n.to, n.payload.body])).toEqual(status === 'rejected' ? [] : [[id,
      `張小美 刪除了你的一筆還款 NT$500${status === 'pending' ? '，不用再確認' : ''}。這筆在${BECAME}，不影響欠款`]])
  })
})

it('claims nothing about the balance for a state it does not know', () => {
  const r = repay('me', 'me', 'later' as ApprovalStatus)
  for (const shown of [list(r), details(r), history(r)]) {
    expect(shown).toContain(BECAME)
    expect(shown).not.toContain('不影響欠款')
  }
})

describe('two people, or one side unknown: as before', () => {
  it.each(STATUSES)('two people with the same name, %s', status => {
    const r = repay('wang', 'wang2', status)
    expect(list(r)).toContain('王大明還給王大明')
    expect(details(r)).toContain('王大明還給王大明')
    expect(history(r)).toMatch(/王大明(已還給|登記還給)王大明NT\$500/)
    if (status === 'approved') expect(calculation(r)).toContain('王大明已付給王大明')
    for (const shown of [list(r), details(r), history(r), calculation(r)]) expect(shown).not.toContain('自己')
  })
  it.each([undefined, null, ''])('ids that are %j are not one person', missing => {
    const r = repay('me', 'me')
    r.paid_by = missing as string
    r.expense_splits[0].user_id = missing as string
    for (const shown of [list(r), details(r), text(<PaymentHistorySection personOf={personOf} payments={[{ id: 'p', from: r.paid_by, to: r.paid_by, amount: 5, currency: 'TWD', paidAt: r.paid_at, status: 'approved' }]} />)]) {
      expect(shown).toContain('還給')
      expect(shown).not.toContain('自己')
    }
    expect(formatActivityText({ action: 'settlement.confirmed', details: { amount: 5, currency: 'TWD', from_user: missing as string } }, '林小華', nameOf, missing as string)).toBe('林小華 確認了 未知成員 的還款 NT$5')
  })
  it('a repayment without a receiver', () => {
    const r = { ...repay('me', 'me'), expense_splits: [] }
    expect(list(r)).toContain('你還給成員')
    expect(details(r)).toContain('你還給成員')
  })
})

describe('activity', () => {
  const say = (event: ActivityEvent, actorId?: string) => formatActivityText(event, nameOf(actorId ?? 'me'), nameOf, actorId)
  const money = { amount: 500, currency: 'TWD' as const }
  const end = `${BECAME}，不影響欠款`
  it.each(['me', 'wang'])('%s recorded, confirmed, refused and deleted it', id => {
    const own = { ...money, from_user: id, to_user: id, title: '還款' }
    expect(say({ action: 'settlement.created', details: own }, id)).toBe(`${nameOf(id)} 記錄了一筆還款 NT$500，${end}`)
    expect(say({ action: 'settlement.confirmed', details: own }, id)).toBe(`${nameOf(id)} 確認了一筆還款 NT$500，${end}`)
    expect(say({ action: 'settlement.rejected', details: own }, id)).toBe(`${nameOf(id)} 拒絕了一筆還款 NT$500，${end}`)
    expect(say({ action: 'settlement.deleted', details: own }, id)).toBe(`${nameOf(id)} 刪除了一筆還款 NT$500，${end}`)
  })
  it('says whose it is when somebody else recorded or deleted it, in the currency of the record', () => {
    const own = { amount: 1000, currency: 'JPY' as const, from_user: 'wang', to_user: 'wang', title: '還款' }
    expect(say({ action: 'settlement.created', details: own }, 'mei')).toBe(`張小美 記錄了 王大明 的一筆還款 ¥1,000，${end}`)
    expect(say({ action: 'settlement.deleted', details: own }, 'mei')).toBe(`張小美 刪除了 王大明 的一筆還款 ¥1,000，${end}`)
  })
  it('two people with the same name, and records without from_user, read as before', () => {
    expect(say({ action: 'settlement.created', details: { ...money, from_user: 'wang', to_user: 'wang2' } }, 'wang')).toBe('王大明 記錄了還款 NT$500 給 王大明')
    expect(say({ action: 'settlement.confirmed', details: { ...money, from_user: 'wang' } }, 'wang2')).toBe('王大明 確認了 王大明 的還款 NT$500')
    expect(say({ action: 'settlement.rejected', details: { ...money, from_user: 'wang' } }, 'wang2')).toBe('王大明 拒絕了 王大明 的還款 NT$500')
    expect(say({ action: 'settlement.created', details: { ...money, to_user: 'me' } }, 'me')).toBe('林小華 記錄了還款 NT$500 給 林小華')
    expect(say({ action: 'settlement.confirmed', details: { ...money, from_user: 'me' } })).toBe('林小華 確認了 林小華 的還款 NT$500')
  })
})

describe('repayments to confirm', () => {
  const page = async (paid_by: string | undefined, display_name: string, currency: Currency = 'TWD') => {
    db.rows = [{ settlement: { id: 's1', amount: 500, currency, paid_at: '2026-07-01T04:00:00Z', trip_id: 't1', trip: { name: '東京' }, paid_by, payer: { display_name } } }]
    return text(<PendingSettlementList settlements={await getPendingSettlements()} />)
  }
  it.each(['TWD', 'JPY'] as const)('explains my own, which can still be answered, %s', async currency => {
    const shown = await page('me', '林小華', currency)
    expect(shown).toContain(NOTES.pending)
    expect(shown).not.toContain('表示已還你')
    expect(shown).toContain(currency === 'TWD' ? 'NT$500' : '¥500')
    expect(shown).toMatch(/拒絕確認收款$/)
  })
  it('asks about somebody else with my name, or an unknown payer, as before', async () => {
    expect(await page('wang', '林小華')).toContain('林小華表示已還你NT$500')
    expect(await page(undefined, '未知')).toContain('未知表示已還你NT$500')
  })
})

describe('what is settled, and who is waited for', () => {
  const dinner = (paidBy: string, shares: Record<string, number>) => record('expense', paidBy, shares)
  const even = () => [dinner('mei', { me: 800 }), record('settlement', 'me', { mei: 800 })]

  it.each(sides)('only a waiting one of %s left: settled for everybody', id => {
    for (const reader of ['me', 'wang', 'mei']) {
      const v = viewOf([...even(), repay(id, id, 'pending')], reader)
      expect(v.status).toBe('allSettled')
      expect([...v.mine, ...v.others]).toEqual([])
      expect(v.breakdowns.every(b => b.pendingTWD === 0)).toBe(true)
      expect(settlementLine(v, reader, nameOf)).toMatchObject({
        text: '你已結清', notes: reader === id ? [{ text: '有 1 筆自己還自己的還款等你確認，不影響欠款', amountTWD: null }] : [],
      })
      // Still on record
      expect(v.payments.filter(p => p.status === 'pending')).toHaveLength(1)
    }
  })
  it('nobody waits for themselves before paying somebody else', () => {
    const [row, ...rest] = viewOf([dinner('mei', { me: 800 }), repay('me', 'me', 'pending')]).mine
    expect(rest).toEqual([])
    expect(row).toMatchObject({ from: 'me', to: 'mei', amountTWD: 800, remainingTWD: 800, waitFor: [], recount: false })
  })
  it('a real one that waits still does, for the right person', () => {
    const v = viewOf([...even(), record('settlement', 'me', { wang: 300 }, 'pending'), repay('me', 'me', 'pending')])
    expect(v.status).toBe('open')
    expect(v.mine.map(r => [r.from, r.to, r.pendingTWD])).toEqual([['me', 'wang', 300]])
    const owing = viewOf([dinner('mei', { me: 800 }), record('settlement', 'me', { wang: 300 }, 'pending'), repay('me', 'me', 'pending')])
    expect(owing.mine.find(r => r.to === 'mei')?.waitFor).toEqual(['wang'])
  })
  it('two people with the same name still wait for each other', () => {
    expect(viewOf([...even(), repay('wang', 'wang2', 'pending')]).status).toBe('meSettled')
  })
  it('sides that cannot be read are not one person: the ledger stays open', () => {
    const r = repay('me', 'me', 'pending')
    r.paid_by = ''
    r.expense_splits[0].user_id = ''
    expect(viewOf([...even(), r]).status).not.toBe('allSettled')
  })
  it('changes no balance and no transfer, whatever its state', () => {
    const ids = Object.keys(NAMES)
    let random = 7
    const int = (n: number) => (random = (random * 48271) % 2147483647) % n
    for (let round = 0; round < 300; round++) {
      const records = Array.from({ length: 1 + int(10) }, () => {
        const from = int(4)
        const to = ids[(from + 1 + int(3)) % 4]
        const kind = int(3) === 0 ? 'settlement' : 'expense'
        return record(kind, ids[from], { [to]: 1 + int(3000) }, kind === 'expense' ? 'approved' : STATUSES[int(3)])
      })
      const before = viewOf(records)
      const [self, currency] = [ids[int(4)], (['TWD', 'JPY'] as const)[int(2)]]
      for (const status of STATUSES) {
        const after = viewOf([...records, repay(self, self, status, currency)])
        const nets = (v: typeof after) => v.breakdowns.map(b => [b.userId, b.netTWD])
        expect(nets(after)).toEqual(nets(before))
        expect(after.transfers).toEqual(before.transfers)
        expect([after.status, after.mine, after.others]).toEqual([before.status, before.mine, before.others])
      }
    }
  })
})
