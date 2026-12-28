import { describe, expect, it } from 'vitest'
import { buildSettlementView, type LedgerRecord } from '@/lib/utils/settlement-view'
import { calculateNetBalances, minimizeTransfers } from '@/lib/utils/balance'
import { countsTowardBalance } from '@/lib/utils/expenses'
import { CURRENCIES, FOREIGN_CURRENCIES, leftoverLimit, splitEqually } from '@/lib/utils/currency'
import type { ApprovalStatus, Currency, ForeignCurrency } from '@/types/database'

const cents = (n: number) => Math.round(n * 100)
let seq = 0
const record = (kind: 'expense' | 'settlement', paid_by: string, shares: Record<string, number>, currency: Currency, status: ApprovalStatus): LedgerRecord => {
  const id = `r${String(++seq).padStart(7, '0')}`
  return {
    id, kind, title: id, currency, paid_by, paid_at: '2026-07-01T04:00:00Z', created_at: `2026-07-01T04:00:00.${String(seq).padStart(7, '0')}Z`,
    amount: cents(Object.values(shares).reduce((a, b) => a + b, 0)) / 100,
    expense_splits: Object.entries(shares).map(([user_id, amount]) => ({ expense_id: id, user_id, amount, approval_status: status })),
  }
}
const spend = (paidBy: string, shares: Record<string, number>, currency: Currency = 'TWD') => record('expense', paidBy, shares, currency, 'approved')
const repay = (from: string, to: string, amount: number, currency: Currency = 'TWD', status: ApprovalStatus = 'approved') => record('settlement', from, { [to]: amount }, currency, status)
const view = (records: LedgerRecord[], foreignCurrency: Currency | null, exchangeRate: number | null, meId = 'a', memberIds = ['a', 'b', 'c', 'd']) =>
  buildSettlementView({ records, memberIds, meId, foreignCurrency, exchangeRate })

/** What the repayment form suggests for an amount in this currency. */
const suggested = (amountTWD: number, currency: Currency, rate: number) =>
  Number((amountTWD / rate).toFixed(CURRENCIES[currency].decimals))

const RATES: [Currency, number][] = [['JPY', 0.2187], ['KRW', 0.0235], ['VND', 0.0012], ['USD', 32.15]]

describe('what counts as a conversion leftover', () => {
  // Each case leaves `leftover` after a repayment in the ledger's own currency
  const after = (currency: Currency, rate: number, paid: number, paidTWD: number, leftover: number) =>
    view([spend('b', { a: Math.round((paidTWD + leftover) * 100) / 100 }), repay('a', 'b', paid, currency)], currency, rate)

  it.each([
    ['JPY', 0.2187, 1000, 218.7, 0.22],
    ['USD', 32.15, 10, 321.5, 0.32],
    // Their unit is worth a cent or two, less than the rounding of the records themselves
    ['KRW', 0.0235, 10000, 235, 0.1],
    ['VND', 0.0012, 100000, 120, 0.1],
  ] as [Currency, number, number, number, number][])('%s: below the threshold is dropped, the threshold itself still shows', (currency, rate, paid, paidTWD, limit) => {
    expect(after(currency, rate, paid, paidTWD, limit - 0.01).status).toBe('allSettled')
    expect(after(currency, rate, paid, paidTWD, limit).transfers).toEqual([{ from: 'a', to: 'b', amountTWD: limit }])
    expect(after(currency, rate, paid, paidTWD, limit + 0.01).transfers).toEqual([{ from: 'a', to: 'b', amountTWD: limit + 0.01 }])
  })

  it('leaves a small debt alone when neither side repaid in foreign currency', () => {
    const records = [
      spend('b', { a: 321.6 }), repay('a', 'b', 10, 'USD'),
      spend('d', { c: 0.3 }),
    ]
    expect(view(records, 'USD', 32.15).transfers).toEqual([{ from: 'c', to: 'd', amountTWD: 0.3 }])
  })

  it('only a confirmed repayment counts, never a pending or rejected one', () => {
    const rows = (status: ApprovalStatus) => view([spend('b', { a: 218.8 }), repay('a', 'b', 1000, 'JPY', status)], 'JPY', 0.2187)
    expect(rows('approved').transfers).toEqual([])
    for (const status of ['pending', 'rejected'] as const) expect(rows(status).transfers).toEqual([{ from: 'a', to: 'b', amountTWD: 218.8 }])
    expect(rows('pending').status).toBe('open')
  })

  it('a missing, zero or unreadable rate never hides a debt', () => {
    const small = [spend('b', { a: 1000.1 }), repay('a', 'b', 1000, 'JPY')]
    for (const rate of [null, 0, NaN, -1, Infinity, 'x' as unknown as number]) {
      expect(view(small, 'JPY', rate).transfers).toEqual([{ from: 'a', to: 'b', amountTWD: 0.1 }])
      expect(view([spend('b', { a: 500 }, 'JPY')], 'JPY', rate).status).toBe('open')
    }
  })

  it('writes out how much is left when several leftovers land on one person', () => {
    const people = Array.from({ length: 9 }, (_, i) => `p${i}`)
    const records = [spend('a', Object.fromEntries(people.map(p => [p, 193]))), ...people.map(p => repay(p, 'a', 882, 'JPY'))]
    const v = view(records, 'JPY', 0.2187)
    expect(v.status).toBe('allSettled')
    expect(v.breakdowns[0].netTWD).toBe(0.99)
    expect(v.leftoverText).toBe('剩下 NT$0.99，是換算零頭，不用處理')
    expect(view(records, 'JPY', 0.2187, 'p0').leftoverText).toBe('剩下 NT$0.11，是換算零頭，不用處理')
  })

  it('pairs equal balances alike whatever order the page loaded the records in', () => {
    const records = [spend('a', { c: 0.3, d: 0.3 }), spend('b', { a: 0.2 }), repay('c', 'd', 10, 'JPY'), repay('d', 'c', 10, 'JPY')]
    const [loaded, reversed] = [records, [...records].reverse()].map(r => view(r, 'JPY', 0.2187))
    expect(reversed.transfers).toEqual(loaded.transfers)
    expect(loaded.transfers.length).toBeGreaterThan(0)
  })

  describe('names a direction only between two people who repaid one way', () => {
    const text = (records: LedgerRecord[], meId: string, members = ['a', 'b']) => view(records, 'JPY', 0.2187, meId, members).leftoverText
    const neutral = (amount: string) => `剩下 NT$${amount}，是換算零頭，不用處理`

    it('two people: short, or too much', () => {
      const short = [spend('b', { a: 100.27 }), repay('a', 'b', 458, 'JPY')]
      expect([text(short, 'a'), text(short, 'b')]).toEqual(['零頭 NT$0.11，不用再付', '少收 NT$0.11，是換算零頭'])
      const over = [spend('b', { a: 99.9 }), repay('a', 'b', 457, 'JPY')]
      expect([text(over, 'a'), text(over, 'b')]).toEqual(['多付 NT$0.05，是換算零頭', '多收 NT$0.05，是換算零頭'])
      // The same ledger with one more member
      for (const who of ['a', 'b']) {
        expect(text(short, who, ['a', 'b', 'c'])).toBe(neutral('0.11'))
        expect(text(over, who, ['a', 'b', 'c'])).toBe(neutral('0.05'))
      }
    })

    it('two people who repaid each other', () => {
      // a repaid 100 long ago; now b repays a 50 with ¥228 = 49.86, so a is short, not over
      const records = [spend('b', { a: 100 }), repay('a', 'b', 100), spend('a', { b: 50 }), repay('b', 'a', 228, 'JPY')]
      for (const who of ['a', 'b']) expect(text(records, who)).toBe(neutral('0.14'))
    })

    it('someone no longer a member still counts as a third person', () => {
      const records = [spend('b', { a: 100.27 }), repay('a', 'b', 458, 'JPY'), spend('gone', { a: 10 }), repay('a', 'gone', 10)]
      expect(text(records, 'a')).toBe(neutral('0.11'))
    })
  })

  it('never exceeds NT$1, so a mistyped rate cannot hide a debt', () => {
    const records = [spend('b', { a: 20 }), spend('b', { a: 100 }, 'JPY'), repay('a', 'b', 100, 'JPY')]
    expect(view(records, 'JPY', 21.87).transfers).toEqual([{ from: 'a', to: 'b', amountTWD: 20 }])
    const one = (owed: number) => view([spend('b', { a: owed }), spend('b', { a: 100 }, 'JPY'), repay('a', 'b', 100, 'JPY')], 'JPY', 21.87).status
    expect([one(0.99), one(1)]).toEqual(['allSettled', 'open'])
  })

  it('the NT$1 cap does not reach any supported currency at a normal rate', () => {
    // Market rates of 2026-12-28, tw.rter.info
    const market: Record<ForeignCurrency, number> = { JPY: 0.2039, KRW: 0.0248, VND: 0.0013, USD: 33.075, HKD: 4.2197, CNY: 4.9487, EUR: 35.3479, THB: 0.9711, GBP: 42.2301 }
    expect(Object.keys(market).sort()).toEqual([...FOREIGN_CURRENCIES].sort())
    for (const c of FOREIGN_CURRENCIES) expect(leftoverLimit(c, market[c]), c).toBeLessThan(0.5)
  })
})

describe('repaying the suggested amount settles the ledger', () => {
  const settle = (records: LedgerRecord[], currency: Currency, rate: number, pick: (i: number) => Currency = () => currency) => {
    view(records, currency, rate).transfers.forEach((t, i) => {
      const paidIn = pick(i)
      records.push(repay(t.from, t.to, paidIn === 'TWD' ? t.amountTWD : suggested(t.amountTWD, paidIn, rate), paidIn))
    })
    return view(records, currency, rate)
  }

  it.each(RATES)('%s: at once, in two instalments, and mixed with TWD', (currency, rate) => {
    let olderRuleOpen = 0
    for (let debt = 9990; debt < 10090; debt++) {
      const owed = debt / 100
      const once = [spend('b', { a: owed })]
      expect(settle(once, currency, rate).status).toBe('allSettled')
      const counted = calculateNetBalances(once, once.flatMap(r => r.expense_splits), rate)
      if (minimizeTransfers(counted).length > 0) olderRuleOpen++

      const half = suggested(owed / 2, currency, rate)
      expect(settle([spend('b', { a: owed }), repay('a', 'b', half, currency)], currency, rate).status).toBe('allSettled')
      expect(settle([spend('b', { a: owed }), repay('a', 'b', 40.4)], currency, rate).status).toBe('allSettled')
      // Two receivers, one repaid in each currency
      expect(settle([spend('b', { a: owed }), spend('c', { a: 55.55 })], currency, rate, i => (i ? 'TWD' : currency)).status).toBe('allSettled')
    }
    if (currency === 'JPY' || currency === 'USD') expect(olderRuleOpen).toBeGreaterThan(50)
  })

  it.each(RATES)('%s: a foreign debt repaid in that currency stays settled after a rate change', (currency, rate) => {
    const unit = 10 ** -CURRENCIES[currency].decimals
    let olderRuleOpen = 0
    for (let k = 1; k <= 200; k++) {
      const records = [1, 2, 3].map(n => spend('b', { a: Math.round((k * 37 + n * 1001)) * unit, b: k * unit }, currency))
      expect(settle(records, currency, rate).status).toBe('allSettled')
      const newRate = Math.round(rate * 11000) / 10000
      expect(view(records, currency, newRate).status).toBe('allSettled')
      if (minimizeTransfers(calculateNetBalances(records, records.flatMap(r => r.expense_splits), newRate)).length > 0) olderRuleOpen++
    }
    expect(olderRuleOpen).toBeGreaterThan(0)
  })

  it('a TWD debt repaid in foreign currency is revalued by a new rate, as before', () => {
    const records = [spend('b', { a: 32150 }), repay('a', 'b', 1000, 'USD')]
    expect(view(records, 'USD', 32.15).status).toBe('allSettled')
    expect(view(records, 'USD', 32.5).transfers).toEqual([{ from: 'b', to: 'a', amountTWD: 350 }])
  })
})

describe('a pending repayment against the transfer it pays', () => {
  const mine = (paid: number, currency: Currency = 'JPY', owed = 99.9) =>
    view([spend('b', { a: owed }), repay('a', 'b', paid, currency, 'pending')], 'JPY', 0.2187).mine[0]

  it('ignores a difference below the threshold, both ways', () => {
    expect(mine(457)).toMatchObject({ amountTWD: 99.9, pendingTWD: 99.95, remainingTWD: 0, overTWD: 0 })
    expect(mine(456)).toMatchObject({ amountTWD: 99.9, pendingTWD: 99.73, remainingTWD: 0, overTWD: 0 })
  })

  it('still reports a real difference', () => {
    // ¥300 = 66.00 at 0.22: exactly one unit over, which floating point would call less
    const exact = view([spend('b', { a: 65.78 }), repay('a', 'b', 300, 'JPY', 'pending')], 'JPY', 0.22).mine[0]
    expect(exact.overTWD).toBe(0.22)
    expect(mine(460).overTWD).toBe(0.7)
    expect(mine(450).remainingTWD).toBe(1.48)
    // TWD needs no rounding
    expect(mine(99.8, 'TWD')).toMatchObject({ remainingTWD: 0.1, overTWD: 0 })
    expect(mine(100, 'TWD').overTWD).toBe(0.1)
  })
})

describe('order of the loaded records', () => {
  it.each([['TWD', null, null], ['foreign', 'JPY', 0.2187]] as const)('%s ledger: equal amounts pair the same way', (_, currency, rate) => {
    const records = [spend('b', { a: 50, d: 50 }), spend('c', { a: 50, d: 50 })]
    const shuffled = [...records].reverse().map(r => ({ ...r, expense_splits: [...r.expense_splits].reverse() }))
    const [one, other] = [records, shuffled].map(r => view(r, currency, rate))
    expect(one.transfers).toHaveLength(2)
    expect(other.transfers).toEqual(one.transfers)
    expect(other.breakdowns.map(b => b.netTWD)).toEqual(one.breakdowns.map(b => b.netTWD))
  })
})

describe('random ledgers', () => {
  const prng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  it('every net is unchanged; without a foreign currency so is every transfer', () => {
    let dropped = 0
    for (let seed = 1; seed <= 1500; seed++) {
      const rnd = prng(seed)
      const int = (n: number) => Math.floor(rnd() * n)
      const ids = Array.from({ length: 2 + int(6) }, (_, i) => `u${i}`)
      const [currency, rate] = seed % 3 === 0 ? [null, null] : RATES[seed % 4]
      const pick = (): Currency => (currency && rnd() < 0.6 ? currency : 'TWD')
      const records = Array.from({ length: 1 + int(12) }, () => {
        const c = pick()
        const total = CURRENCIES[c].decimals ? (1 + int(500000)) / 100 : 1 + int(90000)
        const parts = splitEqually(total, ids.length, c)
        return spend(ids[int(ids.length)], Object.fromEntries(ids.map((id, i) => [id, parts[i]])), c)
      })
      const legacy = () => {
        const counted = records.filter(countsTowardBalance)
        const net = calculateNetBalances(counted, counted.flatMap(r => r.expense_splits), rate ?? 1)
        return { net, transfers: minimizeTransfers(net) }
      }
      for (const t of legacy().transfers) {
        if (rnd() < 0.2) continue
        const c = pick()
        const amount = c === 'TWD' ? t.amountTWD : suggested(t.amountTWD, c, rate!)
        if (amount > 0) records.push(repay(t.from, t.to, amount, c, rnd() < 0.8 ? 'approved' : 'pending'))
      }
      const before = legacy()
      const v = buildSettlementView({ records, memberIds: ids, meId: ids[0], foreignCurrency: currency, exchangeRate: rate })
      for (const { userId, netTWD } of before.net) expect(cents(v.breakdowns.find(b => b.userId === userId)!.netTWD) + 0).toBe(cents(netTWD) + 0)
      const reloaded = [...records].reverse().map(r => ({ ...r, expense_splits: [...r.expense_splits].reverse() }))
      expect(buildSettlementView({ records: reloaded, memberIds: ids, meId: ids[0], foreignCurrency: currency, exchangeRate: rate })).toMatchObject({
        transfers: v.transfers, mine: v.mine, leftoverText: v.leftoverText,
        breakdowns: v.breakdowns.map(b => ({ userId: b.userId, netTWD: b.netTWD })),
      })
      if (!currency) {
        expect(v.transfers).toEqual(before.transfers)
        expect(v.leftoverText).toBeNull()
      } else {
        // Nothing but small transfers may disappear, and what stays is untouched
        const kept = new Set(v.transfers.map(t => JSON.stringify(t)))
        const gone = before.transfers.filter(t => !kept.has(JSON.stringify(t)))
        expect(before.transfers.length - gone.length).toBe(v.transfers.length)
        for (const t of gone) expect(t.amountTWD).toBeLessThan(0.33)
        dropped += gone.length
      }
    }
    expect(dropped).toBeGreaterThan(200)
  })
})
