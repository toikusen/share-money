import { describe, expect, it } from 'vitest'
import { buildSettlementView, repaymentTerms, type LedgerRecord, type SettlementView } from '@/lib/utils/settlement-view'
import { CURRENCIES, splitEqually } from '@/lib/utils/currency'
import { wholeNets } from '@/lib/utils/whole-amounts'
import type { ApprovalStatus, Currency } from '@/types/database'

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
const repay = (from: string, to: string, amount: number, status: ApprovalStatus = 'approved', currency: Currency = 'TWD') => record('settlement', from, { [to]: amount }, currency, status)
const view = (records: LedgerRecord[], fx: [Currency, number] | null = null, ids = ['a', 'b', 'c', 'd'], meId = ids[0]) =>
  buildSettlementView({ records, memberIds: ids, meId, foreignCurrency: fx?.[0] ?? null, exchangeRate: fx?.[1] ?? null })
const list = (v: SettlementView) => v.transfers.map(t => `${t.from}>${t.to} ${t.amountTWD}`)
const asked = (v: SettlementView, id: string) => v.transfers.reduce((s, t) => s + (t.to === id ? t.amountTWD : 0) - (t.from === id ? t.amountTWD : 0), 0)
/** 100 for three, paid by a */
const hundred = () => spend('a', { a: 33.34, b: 33.33, c: 33.33 })

describe('whole amounts: examples', () => {
  it('100 for three: 33 each, settled afterwards, the cents still in the nets', () => {
    const records = [hundred()]
    expect(list(view(records))).toEqual(['b>a 33', 'c>a 33'])
    records.push(repay('b', 'a', 33))
    expect(list(view(records))).toEqual(['c>a 33'])
    records.push(repay('c', 'a', 33))
    const v = view(records)
    expect(v.status).toBe('allSettled')
    expect(v.breakdowns.map(b => b.netTWD)).toEqual([0.66, -0.33, -0.33, 0])
    expect(v.leftoverText).toBe('剩下 NT$0.66，是取整數的零頭，不用處理')
    expect(repaymentTerms(v.breakdowns[1]).at(-1)).toEqual({ sign: '＝', label: '零頭，不用給', amountTWD: 0.33 })
  })

  it('half a dollar is rounded up, whoever owes it, and stays settled', () => {
    for (const [from, to] of [['a', 'b'], ['b', 'a']]) {
      const debt = spend(to, { [from]: 100.5 })
      expect(list(view([debt]))).toEqual([`${from}>${to} 101`])
      for (const paid of [101, 100.5]) expect(view([debt, repay(from, to, paid)]).status, `${paid}`).toBe('allSettled')
      expect(list(view([spend(to, { [from]: 0.5 })]))).toEqual([`${from}>${to} 1`])
    }
  })

  it('small debts: not asked for alone, said so, and never lost', () => {
    const one = view([spend('b', { a: 0.3 })], null, ['a', 'b'])
    expect([one.transfers, one.status, one.leftoverText]).toEqual([[], 'allSettled', '剩下 NT$0.30，是取整數的零頭，不用處理'])
    expect(list(view([spend('b', { a: 0.3 }), spend('b', { a: 0.4 })]))).toEqual(['a>b 1'])
    // Nine times 0.9 is 8.10, not nothing
    const nine = wholeNets(new Map([['a', 810], ...Array.from({ length: 9 }, (_, i): [string, number] => [`p${i}`, -90])]), new Map())
    expect(nine.get('a')).toBeGreaterThanOrEqual(8)
  })

  it('equal shares are asked the same amount when the payer can take the difference', () => {
    const v = view([spend('a', { a: 1666.68, b: 1666.66, c: 1666.66 })])
    expect(list(v)).toEqual(['b>a 1667', 'c>a 1667'])
  })

  it('everybody stops 0.90 short: the one who paid is not left with the loss', () => {
    const people = ['p1', 'p2', 'p3', 'p4', 'p5']
    const v = view([spend('a', Object.fromEntries(people.map(p => [p, 10.9]))), ...people.map(p => repay(p, 'a', 10))], null, ['a', ...people])
    expect(v.breakdowns[0].netTWD).toBe(4.5)
    expect(v.transfers.reduce((s, t) => s + t.amountTWD, 0)).toBeGreaterThanOrEqual(4)
  })

  it('cents of a later expense are not blamed on the repayment', () => {
    const v = view([spend('b', { a: 100 }), repay('a', 'b', 100), spend('a', { b: 0.4 })], null, ['a', 'b'])
    expect(v.leftoverText).toBe('剩下 NT$0.40，是取整數的零頭，不用處理')
  })

  it('without any expense there is nothing to say about cents', () => {
    const v = view([repay('a', 'b', 0.5)], null, ['a', 'b'])
    expect([v.status, v.leftoverText]).toEqual(['empty', null])
  })

  it('says which way the money goes, also where the shared conversion error turns it round', () => {
    const share = { a: 4, b: 4, c: 4 }
    const v = view([...Array.from({ length: 400 }, () => spend('a', share, 'JPY')), spend('d', { a: 0.3 })], ['JPY', 0.2187])
    const d = v.breakdowns[3]
    expect([d.netTWD, asked(v, 'd')]).toEqual([0.3, -1])
    expect(repaymentTerms(d).at(-1)).toEqual({ sign: '＝', label: '還要付', amountTWD: 1 })
  })

  it('no usable rate: exact, also when the only foreign record still waits', () => {
    const v = view([spend('b', { a: 100.5 }), repay('a', 'b', 3, 'pending', 'USD')], ['USD', null as unknown as number])
    expect(v.mine[0]).toMatchObject({ amountTWD: 100.5, remainingTWD: 97.5 })
  })

  it('never writes -0', () => {
    for (const n of wholeNets(new Map([['a', -30], ['b', 30], ['c', 0]]), new Map([['a', 0]])).values()) expect(Object.is(n, -0)).toBe(false)
    const v = view([hundred(), repay('b', 'a', 33), repay('c', 'a', 33)])
    for (const b of v.breakdowns) for (const n of [b.netTWD, b.tailTWD, b.pendingTWD]) expect(Object.is(n, -0)).toBe(false)
  })

  it('conversion made up more than a dollar: shared, not left to one person', () => {
    const e = new Map([['a', 10000], ['b', -4000], ['c', -5770]])
    const asked = wholeNets(e, new Map())
    expect([...asked.values()].reduce((s, n) => s + n, 0)).toBe(0)
    for (const [id, n] of e) expect(Math.abs(n - 100 * asked.get(id)!)).toBeLessThan(100 + 230 / 3 + 1)
  })
})

describe('what happens to a repayment', () => {
  const debt = () => spend('b', { a: 100.4 })
  it('in part, in two goes, refused, deleted', () => {
    expect(list(view([debt(), repay('a', 'b', 40)]))).toEqual(['a>b 60'])
    expect(view([debt(), repay('a', 'b', 40), repay('a', 'b', 60)]).status).toBe('allSettled')
    for (const records of [[debt(), repay('a', 'b', 40), repay('a', 'b', 60, 'rejected')], [debt(), repay('a', 'b', 40)]]) expect(list(view(records))).toEqual(['a>b 60'])
  })

  it('typed with cents', () => {
    expect(list(view([debt(), repay('a', 'b', 40.4)]))).toEqual(['a>b 60'])
    expect(list(view([debt(), repay('a', 'b', 40.25)]))).toEqual(['a>b 60'])
    expect(view([debt(), repay('a', 'b', 100.4)]).leftoverText).toBeNull()
  })

  it('pending: what remains is what will be asked once it is confirmed', () => {
    // 33.50 is asked as 34. Taking 32.50 from that would leave 2, but only 1 will be owed.
    const rows = (paid: number, status: ApprovalStatus) => view([spend('b', { a: 33.5 }), repay('a', 'b', paid, status)])
    expect(rows(32.5, 'pending').mine[0]).toMatchObject({ amountTWD: 34, pendingTWD: 32.5, remainingTWD: 1, overTWD: 0 })
    expect(list(rows(32.5, 'approved'))).toEqual(['a>b 1'])
    // 100.40 is asked as 100: 0.80 less than that is still 1.20 less than owed
    const short = (status: ApprovalStatus) => view([debt(), repay('a', 'b', 99.2, status)])
    expect(short('pending').mine[0].remainingTWD).toBe(1)
    expect(list(short('approved'))).toEqual(['a>b 1'])
    expect(rows(34, 'pending').mine[0]).toMatchObject({ remainingTWD: 0, overTWD: 0, waitFor: [] })
    expect(rows(34, 'pending').status).toBe('open')
  })

  it('a tiny pending foreign repayment does not disappear', () => {
    const v = view([spend('b', { a: 100 }), repay('a', 'b', 2, 'pending', 'JPY')], ['JPY', 0.2187])
    expect(v.mine[0].pendingTWD).toBe(0.44)
  })
})

// Many ledgers each: allow for a busy machine
describe('random ledgers', { timeout: 30_000 }, () => {
  const prng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const RATES: [Currency, number][] = [['JPY', 0.2187], ['KRW', 0.0235], ['VND', 0.0012], ['USD', 32.15]]
  const net = (v: SettlementView, id: string) => v.breakdowns.find(b => b.userId === id)!
  function start(seed: number, foreign: boolean) {
    const rnd = prng(seed)
    const int = (n: number) => Math.floor(rnd() * n)
    const ids = Array.from({ length: 2 + int(7) }, (_, i) => `u${i}`)
    const fx = foreign ? RATES[seed % 4] : null
    const expense = () => {
      const c: Currency = fx && rnd() < 0.6 ? fx[0] : 'TWD'
      const total = CURRENCIES[c].decimals ? (rnd() < 0.7 ? 1 + int(3000) : (1 + int(300000)) / 100) : 1 + int(90000)
      const among = ids.filter(() => rnd() < 0.8)
      if (among.length === 0) among.push(ids[0])
      const parts = splitEqually(total, among.length, c)
      return spend(ids[int(ids.length)], Object.fromEntries(among.map((id, i) => [id, parts[i]])), c)
    }
    return { rnd, int, ids, fx, expense, records: Array.from({ length: 1 + int(12) }, expense) }
  }

  it('TWD: paying what is asked settles at once; a part payment changes nobody else', () => {
    let parts = 0
    for (let seed = 1; seed <= 300; seed++) {
      const { int, ids, expense, records } = start(seed, false)
      const look = () => {
        const v = view(records, null, ids)
        for (const b of v.breakdowns) expect(Math.abs(cents(b.tailTWD)), `seed ${seed}`).toBeLessThan(100)
        expect(view([...records].reverse(), null, ids).transfers).toEqual(v.transfers)
        return v
      }
      for (let more = 0; more < 2; more++) {
        const before = look()
        if (before.transfers.length > 0) {
          const t = before.transfers[int(before.transfers.length)]
          const part = 1 + int(t.amountTWD)
          records.push(repay(t.from, t.to, part))
          const now = look()
          // Stopping less than NT$1 short counts as done, which moves the odd dollar
          const plain = (id: string, change: number) => Math.abs(net(now, id).netTWD) >= 1 || asked(before, id) + change === 0
          if (plain(t.from, part) && plain(t.to, -part)) {
            parts++
            for (const id of ids) expect(asked(now, id), `seed ${seed} ${id}`).toBe(asked(before, id) + (id === t.from ? part : id === t.to ? -part : 0))
          }
        }
        look().transfers.forEach(t => records.push(repay(t.from, t.to, t.amountTWD)))
        expect(look().transfers, `seed ${seed}`).toEqual([])
        records.push(expense())
      }
    }
    expect(parts).toBeGreaterThan(400)
  })

  it('foreign or mixed: settled at once in at least 98%, otherwise after one more payment', () => {
    let [ledgers, again] = [0, 0]
    for (let seed = 1; seed <= 1200; seed++) {
      const { rnd, ids, fx, records } = start(seed, true)
      const [currency, rate] = fx!
      view(records, fx, ids).transfers.forEach(t => {
        const amount = Number((t.amountTWD / rate).toFixed(CURRENCIES[currency].decimals))
        records.push(rnd() < 0.7 && amount > 0 ? repay(t.from, t.to, amount, 'approved', currency) : repay(t.from, t.to, t.amountTWD))
      })
      ledgers++
      const left = view(records, fx, ids)
      for (const b of left.breakdowns) expect(Math.abs(cents(b.tailTWD)), `seed ${seed}`).toBeLessThan(100)
      if (left.transfers.length === 0) continue
      again++
      left.transfers.forEach(t => { expect(t.amountTWD).toBe(1); records.push(repay(t.from, t.to, 1)) })
      expect(view(records, fx, ids).transfers, `seed ${seed}`).toEqual([])
    }
    expect(again / ledgers).toBeLessThan(0.02)
  })

  it('pending: remaining is what the payer is asked for once confirmed, in cents and foreign money too', () => {
    let [seen, odd] = [0, 0]
    for (let seed = 1; seed <= 1500; seed++) {
      const { rnd, int, ids, fx, records } = start(seed, seed % 2 === 0)
      const { transfers } = view(records, fx, ids)
      if (transfers.length === 0) continue
      const t = transfers[int(transfers.length)]
      const inForeign = fx && rnd() < 0.6
      const typed = cents(t.amountTWD * rnd() + 0.01) / 100
      const amount = inForeign ? Math.floor(typed / fx[1]) : typed
      if (amount <= 0) continue
      const paid = (status: ApprovalStatus) => view([...records, repay(t.from, t.to, amount, status, inForeign ? fx[0] : 'TWD')], fx, ids)
      const [waiting, confirmed] = [paid('pending'), paid('approved')]
      const rows = [...waiting.mine, ...waiting.others].filter(r => r.from === t.from)
      if (rows.some(r => r.overTWD > 0)) continue
      seen++
      if (rows.some(r => r.pendingTWD % 1 !== 0)) odd++
      expect(rows.reduce((s, r) => s + r.remainingTWD, 0), `seed ${seed}`).toBe(Math.max(0, -asked(confirmed, t.from)))
      for (const r of rows) expect(Number.isInteger(r.remainingTWD)).toBe(true)
    }
    expect(Math.min(seen, odd)).toBeGreaterThan(500)
  })
})
