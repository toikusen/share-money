import { describe, expect, it } from 'vitest'
import { askedText, choiceText, isFinalError, mergeError, summarizeAmounts, type MergeExpense } from '@/lib/utils/member-merge'
import type { Asked } from '@/lib/utils/merge-amounts'

const asked = (amount: number, over: Partial<Asked> = {}): Asked => ({ asked: amount, left: amount, sent: 0, received: 0, ...over })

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
    expect(mergeError({ message: 'PREVIEW_OUTDATED' }, true).error).toContain('帳目或匯率剛剛有人改過')
    expect(mergeError({ message: 'INVALID_CHOICES' }, false).error).toContain('帳目或匯率剛剛有人改過')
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

describe('askedText', () => {
  it('says pay or collect, without a minus sign', () => {
    expect([-1234567, 33.3, 0].map(n => askedText(asked(n)))).toEqual(['要付 NT$1,234,567', '要收 NT$33.30', '不用付也不用收'])
  })
  it('names what waits, and what is left only where that is another amount', () => {
    expect(askedText(asked(-100, { sent: 40, left: -60 }))).toBe('要付 NT$100（付出的 NT$40 等確認，還剩 NT$60）')
    expect(askedText(asked(-100, { sent: 100, left: 0 }))).toBe('要付 NT$100（付出的 NT$100 等確認）')
    expect(askedText(asked(0, { received: 50 }))).toBe('不用付也不用收（收到的 NT$50 等確認）')
    expect(askedText(asked(100, { left: 99 }))).toBe('要收 NT$100（還剩 NT$99）')
    expect(askedText(asked(1, { left: 0 }))).toBe('要收 NT$1（還剩 NT$0）')
  })
  it('says that everybody is paired anew instead of what is left', () => {
    expect(askedText(asked(-100, { sent: 150, left: null }))).toBe('要付 NT$100（付出的 NT$150 等確認，確認後會重新計算）')
    expect(askedText(asked(50, { left: null }))).toBe('要收 NT$50（別人的還款確認後會重新計算）')
  })
})

describe('summarizeAmounts', () => {
  const sort = (before: Asked, after: Asked, absorbed = asked(0)) =>
    summarizeAmounts({ people: [{ userId: 'mei', before, after }, { userId: 'me', before: asked(5), after: asked(5) }], absorbed, rateMissing: false })
  it('somebody changes as soon as one amount on the page does', () => {
    for (const after of [asked(-101), asked(-100, { sent: 1 }), asked(-100, { received: 1 }), asked(-100, { left: -99 }), asked(-100, { left: null })]) {
      const { changes, unchanged } = sort(asked(-100), after)
      expect([changes.map(c => c.userId), unchanged]).toEqual([['mei'], 1])
      expect(changes[0].before).not.toBe(changes[0].after)
    }
    expect(sort(asked(-100), asked(-100))).toEqual({ changes: [], unchanged: 2, absorbed: null })
  })
  it('names what the 臨時成員 had, if anything', () => {
    expect(sort(asked(1), asked(1), asked(-100)).absorbed).toBe('要付 NT$100')
  })
  it('flags someone who was settled and no longer is, but nobody who still waited', () => {
    const reopened = (before: Asked, after: Asked) => sort(before, after).changes[0]?.reopened
    expect([reopened(asked(0), asked(-33)), reopened(asked(-100), asked(-133)), reopened(asked(1), asked(0)), reopened(asked(0, { sent: 5 }), asked(-5)), reopened(asked(0), asked(0, { sent: 5 }))])
      .toEqual([true, false, false, false, false])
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
