import { describe, expect, it } from 'vitest'
import { balanceText, choiceText, isFinalError, mergeError, summarizeNets, type MergeExpense, type MergeNet } from '@/lib/utils/member-merge'

const who = { memberIds: ['me', 'wang', 'mei', 'dad'], offlineId: 'dad', userId: 'wang', exchangeRate: null }
const twd = (user_id: string, before: number, after: number): MergeNet => ({ user_id, currency: 'TWD', before, after })
const jpy = (user_id: string, before: number, after: number): MergeNet => ({ user_id, currency: 'JPY', before, after })

describe('mergeError', () => {
  it('has its own Chinese text for every code', () => {
    const codes = ['NOT_MEMBER', 'NOT_OWNER', 'MEMBER_UNAVAILABLE', 'TARGET_UNAVAILABLE', 'ALREADY_BOUND_ANOTHER', 'PREVIEW_OUTDATED', 'TRY_AGAIN', 'NOT_BOUND', 'MERGED_BINDING']
    const texts = codes.map(code => {
      const mapped = mergeError({ message: code }, true)
      expect(mapped.code).toBe(code)
      expect(mapped.error).not.toMatch(/[A-Z_]{4,}/)
      return mapped.error
    })
    expect(new Set(texts).size).toBe(codes.length)
    expect(mergeError({ message: 'PREVIEW_OUTDATED' }, true).error).toContain('帳目剛剛有人改過')
    expect(mergeError({ message: 'INVALID_CHOICES' }, false).error).toContain('帳目剛剛有人改過')
    expect(mergeError({ message: 'ALREADY_BOUND_ANOTHER' }, false).error).toContain('一個帳號只能接一位')
  })
  it('treats a deadlock as TRY_AGAIN', () => {
    expect(mergeError({ message: 'deadlock detected', code: '40P01' }, true).code).toBe('TRY_AGAIN')
  })
  it('names who to undo first, whatever the name contains', () => {
    const mapped = mergeError({ message: 'UNDO_LATER_MERGE_FIRST:NOT_OWNER' }, true)
    expect(mapped.code).toBe('UNDO_LATER_MERGE_FIRST')
    expect(mapped.error).toContain('先復原比較晚合併的「NOT_OWNER」')
  })
  it('never passes an unknown message through, and never calls it done', () => {
    for (const error of [null, { message: 'TypeError: fetch failed' }, { message: 'MERGE_NOT_OWNER' }, { message: 'toString' }]) {
      expect(mergeError(error, true)).toEqual({ code: 'UNKNOWN', error: expect.stringContaining('不確定有沒有完成') })
      expect(mergeError(error, false).error).toContain('算不出')
    }
  })
  it('knows which errors another try cannot fix', () => {
    expect(['MEMBER_UNAVAILABLE', 'ALREADY_BOUND_ANOTHER', 'NOT_OWNER'].every(isFinalError)).toBe(true)
    expect(['TRY_AGAIN', 'PREVIEW_OUTDATED', 'UNKNOWN', 'UNDO_LATER_MERGE_FIRST'].some(isFinalError)).toBe(false)
  })
})

describe('balanceText', () => {
  it('says pay or collect, without a minus sign', () => {
    expect(balanceText(-1234567, 'TWD')).toBe('要付 NT$1,234,567')
    expect(balanceText(33.3, 'TWD')).toBe('要收 NT$33.30')
    expect(balanceText(-1200, 'JPY')).toBe('要付 ¥1,200')
    expect(balanceText(0, 'TWD')).toBe('不用付也不用收')
  })
})

describe('summarizeNets', () => {
  it('lists who changes, the account first, and counts the rest without the placeholder', () => {
    const s = summarizeNets([twd('me', 300, 300), twd('mei', -100, -133), twd('dad', -100, 0), twd('wang', -100, -134)], who)
    expect(s.changes.map(c => c.userId)).toEqual(['wang', 'mei'])
    expect(s.changes[0].lines).toEqual([twd('wang', -100, -134)])
    expect(s.unchanged).toBe(1)
    expect(s.absorbed).toEqual([twd('dad', -100, 0)])
    expect(s.changes.some(c => c.reopened)).toBe(false)
  })
  it('counts everyone as unchanged, also in a ledger without records', () => {
    expect(summarizeNets([twd('me', 5, 5), twd('wang', -5, -5), twd('mei', 0, 0), twd('dad', 0, 0)], who))
      .toEqual({ changes: [], unchanged: 3, absorbed: [] })
    expect(summarizeNets([], who).unchanged).toBe(3)
  })
  it('keeps currencies apart and shows only the one that changes', () => {
    const [mei] = summarizeNets([twd('mei', -100, -100), jpy('mei', -1000, -1333)], { ...who, exchangeRate: 0.2 }).changes
    expect(mei.lines).toEqual([jpy('mei', -1000, -1333)])
    expect(mei.reopened).toBe(false)
  })
  it('flags someone who was settled and no longer is', () => {
    const { changes } = summarizeNets([twd('me', 0, -33), twd('mei', -100, -133), twd('wang', 1, 0)], who)
    expect(Object.fromEntries(changes.map(c => [c.userId, c.reopened]))).toEqual({ wang: false, me: true, mei: false })
  })
  it('judges several currencies together: a yen debt paid back in TWD was settled', () => {
    const reopened = (nets: MergeNet[]) => summarizeNets(nets, { ...who, exchangeRate: 0.2 }).changes.find(c => c.userId === 'mei')?.reopened
    expect(reopened([jpy('mei', -1000, -1333), twd('mei', 200, 200)])).toBe(true)
    // zero in one currency, but still owing in the other: not settled before
    expect(reopened([jpy('mei', 0, -333), twd('mei', -200, -200)])).toBe(false)
  })
  it('someone who settled in whole dollars counts as settled', () => {
    const reopened = (before: number, after: number) => summarizeNets([twd('mei', before, after)], who).changes[0]?.reopened
    expect([reopened(-0.33, -50), reopened(0.66, 40), reopened(-0.33, 0.4), reopened(-1, -50), reopened(0, -0.33)]).toEqual([true, true, false, false, false])
  })
})

describe('choiceText', () => {
  const names: Record<string, string> = { me: '你', wang: '王大明', mei: '張小美', dad: '爸爸' }
  const ctx = { offlineId: 'dad', userId: 'wang', nameOf: (id: string) => names[id] }
  const share = (user_id: string, before: number, resplit: number, add: number) => ({ user_id, before, resplit, add })
  const expense: MergeExpense = {
    expense_id: 'e1', title: '晚餐', amount: 400, currency: 'TWD', paid_by: 'me', paid_at: '2026-07-01T04:00:00Z', counted: true, is_equal: true,
    shares: [share('me', 100, 133, 100), share('mei', 100, 133, 100), share('dad', 100, 0, 0), share('wang', 100, 134, 200)],
  }
  it('explains both ways with the amounts from the database', () => {
    expect(choiceText(expense, 'resplit', ctx)).toBe('王大明付 NT$134，另外 2 人各付 NT$133')
    expect(choiceText(expense, 'add', ctx)).toBe('王大明付 NT$200（NT$100 加「爸爸」的 NT$100），其他人不變')
  })
  it('names a single other person, and nobody when it was only the two', () => {
    expect(choiceText({ ...expense, shares: expense.shares.filter(s => s.user_id !== 'mei') }, 'resplit', ctx)).toBe('王大明付 NT$134，你付 NT$133')
    const two = { ...expense, shares: expense.shares.filter(s => ['dad', 'wang'].includes(s.user_id)) }
    expect(choiceText(two, 'add', ctx)).not.toContain('其他人')
  })
})
