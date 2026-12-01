import { describe, it, expect } from 'vitest'
import {
  pendingRecipients,
  memberBoundPayload,
  approvalNeededPayload,
  rejectedPayload,
  approvedPayload,
  settlementRecordedPayload,
} from '@/lib/notify'

describe('pendingRecipients', () => {
  it('excludes the creator and dedupes', () => {
    const splits = [{ user_id: 'me' }, { user_id: 'a' }, { user_id: 'b' }, { user_id: 'a' }]
    expect(pendingRecipients(splits, 'me').sort()).toEqual(['a', 'b'])
  })
  it('returns empty when only the creator splits', () => {
    expect(pendingRecipients([{ user_id: 'me' }], 'me')).toEqual([])
  })
  it('excludes offline members (auto-approved, no device)', () => {
    const splits = [{ user_id: 'me' }, { user_id: 'mom' }, { user_id: 'a' }]
    expect(pendingRecipients(splits, 'me', ['mom'])).toEqual(['a'])
    expect(pendingRecipients(splits, 'me', new Set(['mom', 'a']))).toEqual([])
  })
})

describe('payload builders', () => {
  it('approvalNeeded points to /review', () => {
    const p = approvalNeededPayload('拉麵')
    expect(p.url).toBe('/review')
    expect(p.body).toContain('拉麵')
  })
  it('rejected/approved point to the trip and stay internal paths', () => {
    expect(rejectedPayload('拉麵', 't1').url).toBe('/trips/t1')
    expect(approvedPayload('拉麵', 't1').url).toBe('/trips/t1')
    expect(rejectedPayload('拉麵', 't1').url.startsWith('/')).toBe(true)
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
      .toEqual({ title: '成員已綁定', body: '王小明 已綁定為「媽媽」', url: '/trips/t1' })
    expect(memberBoundPayload('王小明', '媽媽', true, 't1').body).toBe('王小明 合併了「媽媽」的帳目')
  })
})
