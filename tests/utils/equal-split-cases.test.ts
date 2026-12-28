import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { isEqualSplit, splitEqually } from '@/lib/utils/currency'
import type { Currency } from '@/types/database'

// The SQL side (equal_split, used by the merge) runs the same file in merge_smoke.sql.
const file = readFileSync(new URL('../../supabase/tests/equal_split_cases.sql', import.meta.url), 'utf8')
const cases = [...file.matchAll(/^\(([\d.]+), (\d+), '([A-Z]{3})', ([\d.]+), ([\d.]+)\)/gm)]
  .map(([, total, people, currency, first, rest]) => ({
    total: Number(total), people: Number(people), currency: currency as Currency, first: Number(first), rest: Number(rest),
  }))

describe('equal_split_cases.sql', () => {
  it('is read completely', () => {
    expect(cases.length).toBe(18)
  })
  it.each(cases)('$total / $people $currency', ({ total, people, currency, first, rest }) => {
    const expected = [first, ...Array<number>(people - 1).fill(rest)]
    expect(splitEqually(total, people, currency)).toEqual(expected)
    expect(isEqualSplit(total, currency, [...expected].reverse())).toBe(true)
  })
})
