import { describe, it, expect } from 'vitest'
import { approxForeign, convertToTWD, formatAmount, formatTWD, splitEqually, splitEquallyAmong, isEqualSplit, splitWithRemainder } from '@/lib/utils/currency'

describe('convertToTWD', () => {
  it('TWD amount returns unchanged', () => {
    expect(convertToTWD(1000, 'TWD', 0.218)).toBe(1000)
  })
  it('JPY converts using rate, rounded to 2dp', () => {
    expect(convertToTWD(1000, 'JPY', 0.218)).toBe(218)
    expect(convertToTWD(1, 'JPY', 0.218)).toBe(0.22)
  })
})

describe('formatAmount', () => {
  it('JPY: integer with ¥ prefix', () => {
    expect(formatAmount(1000, 'JPY')).toBe('¥1,000')
  })
  it('TWD: 2 decimal with NT$ prefix', () => {
    expect(formatAmount(100.5, 'TWD')).toBe('NT$100.50')
  })
  it('thousands are separated, cents appear only when there are any', () => {
    expect(formatAmount(2000, 'TWD')).toBe('NT$2,000')
    expect(formatAmount(1234567.8, 'TWD')).toBe('NT$1,234,567.80')
    expect(formatAmount(12345, 'USD')).toBe('$12,345')
    expect(formatAmount(0.1 + 0.2, 'USD')).toBe('$0.30')
    expect(formatTWD(99999999999.99)).toBe('NT$99,999,999,999.99')
    expect(formatAmount(-0.001, 'TWD')).toBe('NT$0')
    expect(approxForeign(3000, 'USD', 30)).toBe('約 100 美金')
  })
  it('never writes an unreadable amount as a number', () => {
    expect(formatAmount(NaN, 'TWD')).toBe('NT$—')
    expect(formatTWD(Infinity)).toBe('NT$—')
  })
})

describe('splitEqually', () => {
  it('JPY: remainder goes to first member', () => {
    expect(splitEqually(10, 3, 'JPY')).toEqual([4, 3, 3])
  })
  it('JPY: even split', () => {
    expect(splitEqually(9, 3, 'JPY')).toEqual([3, 3, 3])
  })
  it('TWD: sum equals total', () => {
    const result = splitEqually(10, 3, 'TWD')
    const sum = result.reduce((a, b) => a + b, 0)
    expect(Math.round(sum * 100)).toBe(1000)
    expect(result).toHaveLength(3)
  })
  it('returns [] for count 0', () => {
    expect(splitEqually(100, 0, 'JPY')).toEqual([])
  })
})

describe('splitEquallyAmong', () => {
  const amounts = (splits: { amount: number }[]) => splits.map(s => s.amount)
  it('new expense: the first member takes the remainder', () => {
    expect(amounts(splitEquallyAmong(1000, 'JPY', ['a', 'b', 'c']))).toEqual([334, 333, 333])
  })
  it('saving again keeps the remainder on whoever has it, in any member order', () => {
    const current = splitEquallyAmong(10, 'TWD', ['b', 'a', 'c'])
    expect(current[0]).toEqual({ user_id: 'b', amount: 3.34 })
    for (const ids of [['a', 'b', 'c'], ['c', 'a', 'b']]) {
      expect(splitEquallyAmong(10, 'TWD', ids, current).find(s => s.user_id === 'b')?.amount).toBe(3.34)
      expect(amounts(splitEquallyAmong(10, 'TWD', ids, current)).sort()).toEqual([3.33, 3.33, 3.34])
    }
  })
  it('falls back to the member order when that person is no longer on it', () => {
    expect(splitEquallyAmong(10, 'JPY', ['a', 'c'], [{ user_id: 'b', amount: 4 }, { user_id: 'a', amount: 3 }, { user_id: 'c', amount: 3 }]))
      .toEqual([{ user_id: 'a', amount: 5 }, { user_id: 'c', amount: 5 }])
    expect(splitEquallyAmong(10, 'JPY', [])).toEqual([])
    expect(splitEquallyAmong(10, 'JPY', ['a'])).toEqual([{ user_id: 'a', amount: 10 }])
  })
})

describe('isEqualSplit', () => {
  it('matches an even JPY split', () => {
    expect(isEqualSplit(9, 'JPY', [3, 3, 3])).toBe(true)
  })
  it('matches a JPY split with remainder regardless of order', () => {
    expect(isEqualSplit(10, 'JPY', [3, 4, 3])).toBe(true)
  })
  it('rejects a custom split', () => {
    expect(isEqualSplit(10, 'JPY', [8, 1, 1])).toBe(false)
  })
  it('matches a TWD equal split', () => {
    expect(isEqualSplit(10, 'TWD', splitEqually(10, 3, 'TWD'))).toBe(true)
  })
  it('returns false for empty amounts', () => {
    expect(isEqualSplit(10, 'JPY', [])).toBe(false)
  })
})

describe('splitWithRemainder', () => {
  it('gives custom members their amount and splits the rest equally', () => {
    const result = splitWithRemainder(6000, 'JPY', [
      { id: 'a', custom: 3000 },
      { id: 'b', custom: null },
      { id: 'c', custom: null },
    ])
    expect(result.splits).toEqual([
      { user_id: 'a', amount: 3000 },
      { user_id: 'b', amount: 1500 },
      { user_id: 'c', amount: 1500 },
    ])
    expect(result.customSum).toBe(3000)
    expect(result.remaining).toBe(3000)
    expect(result.autoCount).toBe(2)
    expect(result.valid).toBe(true)
  })

  it('applies JPY rounding remainder to the first auto member', () => {
    const result = splitWithRemainder(1000, 'JPY', [
      { id: 'a', custom: 100 },
      { id: 'b', custom: null },
      { id: 'c', custom: null },
      { id: 'd', custom: null },
    ])
    const amounts = result.splits.map(s => s.amount)
    expect(amounts[0]).toBe(100)
    expect(amounts.slice(1).reduce((s, n) => s + n, 0)).toBe(900)
    expect(amounts.slice(1)).toEqual([300, 300, 300])
  })

  it('handles TWD decimals', () => {
    const result = splitWithRemainder(100, 'TWD', [
      { id: 'a', custom: 33.5 },
      { id: 'b', custom: null },
      { id: 'c', custom: null },
    ])
    const total = result.splits.reduce((s, sp) => s + sp.amount, 0)
    expect(Math.round(total * 100) / 100).toBe(100)
    expect(result.valid).toBe(true)
  })

  it('is invalid when custom amounts exceed the total', () => {
    const result = splitWithRemainder(1000, 'JPY', [
      { id: 'a', custom: 1200 },
      { id: 'b', custom: null },
    ])
    expect(result.valid).toBe(false)
    expect(result.remaining).toBe(-200)
  })

  it('acts as a plain custom split when nobody is auto', () => {
    const exact = splitWithRemainder(1000, 'JPY', [
      { id: 'a', custom: 600 },
      { id: 'b', custom: 400 },
    ])
    expect(exact.valid).toBe(true)

    const mismatch = splitWithRemainder(1000, 'JPY', [
      { id: 'a', custom: 600 },
      { id: 'b', custom: 300 },
    ])
    expect(mismatch.valid).toBe(false)
  })

  it('gives auto members zero when custom amounts consume the total', () => {
    const result = splitWithRemainder(1000, 'JPY', [
      { id: 'a', custom: 1000 },
      { id: 'b', custom: null },
    ])
    expect(result.splits[1].amount).toBe(0)
    expect(result.valid).toBe(true)
  })
})

import { FOREIGN_CURRENCIES, foreignToTwdRate } from '@/lib/utils/currency'

describe('CURRENCIES table', () => {
  it('FOREIGN_CURRENCIES excludes TWD', () => {
    expect(FOREIGN_CURRENCIES).not.toContain('TWD')
    expect(FOREIGN_CURRENCIES).toContain('JPY')
    expect(FOREIGN_CURRENCIES).toContain('HKD')
  })
})

describe('formatAmount (multi-currency)', () => {
  it('KRW: integer with ₩ prefix', () => {
    expect(formatAmount(15000, 'KRW')).toBe('₩15,000')
  })
  it('HKD: 2 decimals with HK$ prefix', () => {
    expect(formatAmount(123.4, 'HKD')).toBe('HK$123.40')
  })
})

describe('splitEqually (zero-decimal currencies)', () => {
  it('KRW splits as integers, remainder to first', () => {
    expect(splitEqually(10, 3, 'KRW')).toEqual([4, 3, 3])
  })
  it('HKD splits with 2 decimals summing to total', () => {
    const result = splitEqually(10, 3, 'HKD')
    expect(Math.round(result.reduce((a, b) => a + b, 0) * 100)).toBe(1000)
  })
})

describe('splitWithRemainder (zero-decimal currencies)', () => {
  it('KRW rounds the auto share to integers', () => {
    const result = splitWithRemainder(1000, 'KRW', [
      { id: 'a', custom: 100 },
      { id: 'b', custom: null },
      { id: 'c', custom: null },
      { id: 'd', custom: null },
    ])
    expect(result.splits[0].amount).toBe(100)
    expect(result.splits.slice(1).map(s => s.amount)).toEqual([300, 300, 300])
  })
})

describe('foreignToTwdRate', () => {
  const usd = { USDTWD: 32.088, USDJPY: 161.522, USDHKD: 7.83788, USDUSD: 1 }
  it('JPY→TWD = USDTWD / USDJPY', () => {
    expect(foreignToTwdRate(usd, 'JPY')).toBe(0.1987)
  })
  it('USD→TWD = USDTWD (USDUSD = 1)', () => {
    expect(foreignToTwdRate(usd, 'USD')).toBe(32.088)
  })
  it('TWD (home currency) returns null', () => {
    expect(foreignToTwdRate(usd, 'TWD')).toBeNull()
  })
  it('missing pair returns null', () => {
    expect(foreignToTwdRate({ USDTWD: 32 }, 'HKD')).toBeNull()
  })
})
