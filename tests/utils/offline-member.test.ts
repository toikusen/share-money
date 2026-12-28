import { describe, it, expect } from 'vitest'
import { claimErrorMessage, offlineMemberErrorMessage } from '@/lib/utils/offline-member'

describe('offlineMemberErrorMessage', () => {
  it('suggests a distinguishing name on DUPLICATE_NAME', () => {
    expect(offlineMemberErrorMessage('DUPLICATE_NAME', '媽媽'))
      .toBe('帳本裡已經有「媽媽」，請加上區別，例如「媽媽（台中）」')
  })
  it('reads the expense count out of MEMBER_HAS_EXPENSES:<n>', () => {
    expect(offlineMemberErrorMessage('MEMBER_HAS_EXPENSES:3', '媽媽'))
      .toBe('媽媽 還有 3 筆帳目，請先修改或刪除這些帳目')
  })
  it('maps known codes and passes unknown messages through', () => {
    expect(offlineMemberErrorMessage('INVALID_NAME', '')).toBe('名字需為 1–20 個字')
    expect(offlineMemberErrorMessage('TOO_MANY_OFFLINE', 'x')).toContain('20')
    expect(offlineMemberErrorMessage('boom', 'x')).toBe('boom')
  })
})

describe('claimErrorMessage', () => {
  it('tells ALREADY_BOUND_ANOTHER apart from ALREADY_BOUND', () => {
    expect(claimErrorMessage('ALREADY_BOUND_ANOTHER')).toContain('只能綁定一位')
    expect(claimErrorMessage('ALREADY_BOUND')).toBe('這位成員已經被綁定了')
  })
  it('maps INVALID_CLAIM and passes unknown messages through', () => {
    expect(claimErrorMessage('INVALID_CLAIM')).toContain('連結已失效')
    expect(claimErrorMessage('MERGE_NOT_OWNER')).toContain('請帳本建立者或管理者處理')
    expect(claimErrorMessage('MERGED_BINDING')).toBe('這次綁定是合併，無法自動解除')
    expect(claimErrorMessage('boom')).toBe('boom')
  })
})
