import { describe, it, expect } from 'vitest'
import {
  pushRecipients,
  memberBoundPayload,
  memberUndonePayload,
  expenseAddedPayload,
  settlementConfirmedPayload,
  settlementRejectedPayload,
  settlementRecordedPayload,
} from '@/lib/notify'

describe('pushRecipients', () => {
  it('excludes the creator and dedupes', () => {
    const splits = [{ user_id: 'me' }, { user_id: 'a' }, { user_id: 'b' }, { user_id: 'a' }]
    expect(pushRecipients(splits, 'me').sort()).toEqual(['a', 'b'])
  })
  it('returns empty when only the creator splits', () => {
    expect(pushRecipients([{ user_id: 'me' }], 'me')).toEqual([])
  })
  it('excludes offline members (no device)', () => {
    const splits = [{ user_id: 'me' }, { user_id: 'mom' }, { user_id: 'a' }]
    expect(pushRecipients(splits, 'me', ['mom'])).toEqual(['a'])
    expect(pushRecipients(splits, 'me', new Set(['mom', 'a']))).toEqual([])
  })
})

describe('payload builders', () => {
  it('expenseAdded only informs: links to the trip, asks for nothing', () => {
    const p = expenseAddedPayload('拉麵', 't1')
    expect(p.url).toBe('/trips/t1')
    expect(p.title).toBe('你被加進一筆帳')
    expect(p.body).toContain('拉麵')
    expect(p.title + p.body).not.toMatch(/審核|確認|同意/)
  })
  it('settlement confirmed/rejected name the amount and link to the trip', () => {
    expect(settlementConfirmedPayload('NT$500', 't1'))
      .toEqual({ title: '還款已確認', body: '對方確認收到還款 NT$500,已計入結算', url: '/trips/t1' })
    expect(settlementRejectedPayload('NT$500', 't1').title).toBe('還款被拒絕')
    expect(settlementRejectedPayload('NT$500', 't1').body).toContain('NT$500')
    expect(settlementRejectedPayload('NT$500', 't1').url).toBe('/trips/t1')
  })
})

describe('settlementRecordedPayload', () => {
  it('names the payer and amount, links to /review', () => {
    const p = settlementRecordedPayload('小明', 'NT$500')
    expect(p.title).toBe('有還款等你確認')
    expect(p.body).toContain('小明')
    expect(p.body).toContain('NT$500')
    expect(p.url).toBe('/review')
  })
})

describe('memberBoundPayload', () => {
  it('words a fresh bind and a merge differently, links to the trip', () => {
    expect(memberBoundPayload('王小明', '媽媽', false, 't1'))
      .toEqual({ title: '成員已綁定', body: '王小明 接手了「媽媽」的帳。如果不是本人，請帳本建立者或管理者解除綁定', url: '/trips/t1' })
    expect(memberBoundPayload('王小明', '媽媽', true, 't1').body).toBe('「媽媽」和 王小明 是同一個人，帳目已經合併，你要付或要收的金額可能有變')
  })
  it('words an undo, links to the trip', () => {
    const p = memberUndonePayload('王小明', 't1')
    expect(p.title).toBe('成員合併已復原')
    expect(p.body).toContain('合併到 王小明 的臨時成員已經分開')
    expect(p.url).toBe('/trips/t1')
  })
})
