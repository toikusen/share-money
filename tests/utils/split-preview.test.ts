import { describe, expect, it } from 'vitest'
import { parseWholeAmount, previewCustomSplit, previewEqualSplit } from '@/lib/utils/split-preview'

describe('amount validation and custom settlement', () => {
  it('rejects unsupported input without changing its monetary meaning', () => {
    for (const raw of ['100.50', '-100', '', '1e3', '12,34', '100000001']) expect(parseWholeAmount(raw)).toBeNull()
    expect(parseWholeAmount('1,200')).toBe(1200)
    expect(parseWholeAmount('0')).toBe(0)
  })
  it('reproduces the unequal Japan example and settles every balance', () => {
    const result = previewCustomSplit([48740, 37630, 8376, 10868].map((paid, i) => ({ name: String(i), paid })), [27916, 29126, 24616, 23956])
    expect(result.nets).toEqual([20824, 8504, -16240, -13088])
    const remaining = [...result.nets]
    for (const t of result.transfers) {
      remaining[Number(t.from)] += t.amountTWD
      remaining[Number(t.to)] -= t.amountTWD
    }
    expect(remaining).toEqual([0, 0, 0, 0])
  })
  it('refuses unreconciled or invalid obligations', () => {
    const payers = [{ name: 'A', paid: 100 }, { name: 'B', paid: 0 }]
    expect(() => previewCustomSplit(payers, [30, 60])).toThrow()
    expect(() => previewCustomSplit(payers, [-10, 110])).toThrow()
    expect(() => previewEqualSplit([])).toThrow()
    expect(() => previewEqualSplit([{ name: 'A', paid: 1.5 }, { name: 'B', paid: 0 }])).toThrow()
  })
})

const settleAll = (payers: { name: string; paid: number }[]) => {
  const { nets, transfers } = previewEqualSplit(payers)
  const after = [...nets]
  for (const t of transfers) {
    after[Number(t.from)] += t.amountTWD
    after[Number(t.to)] -= t.amountTWD
  }
  return after
}

describe('previewEqualSplit', () => {
  it('spreads an indivisible total without losing a dollar', () => {
    const { shares } = previewEqualSplit([
      { name: 'A', paid: 100 },
      { name: 'B', paid: 0 },
      { name: 'C', paid: 0 },
    ])
    expect(shares).toEqual([34, 33, 33])
    expect(shares.reduce((a, b) => a + b)).toBe(100)
  })

  it('leaves everyone at zero once the transfers are made', () => {
    expect(settleAll([
      { name: '小明', paid: 3000 },
      { name: '小華', paid: 1200 },
      { name: '小美', paid: 300 },
    ])).toEqual([0, 0, 0])
  })

  it('needs no transfers when everyone already paid the same', () => {
    const { transfers } = previewEqualSplit([
      { name: 'A', paid: 500 },
      { name: 'B', paid: 500 },
    ])
    expect(transfers).toEqual([])
  })

  it('settles a group where several people are owed money', () => {
    expect(settleAll([
      { name: 'A', paid: 900 },
      { name: 'B', paid: 700 },
      { name: 'C', paid: 0 },
      { name: 'D', paid: 0 },
    ])).toEqual([0, 0, 0, 0])
  })
})
