import { describe, it, expect } from 'vitest'
import { buildSettlementView, flowGroups, paidAheadTWD, repaymentTerms, type LedgerRecord, type SettlementView } from '@/lib/utils/settlement-view'
import { calculateNetBalances } from '@/lib/utils/balance'
import { countsTowardBalance } from '@/lib/utils/expenses'
import { convertToTWD, splitEqually } from '@/lib/utils/currency'
import type { ApprovalStatus, Currency } from '@/types/database'

const cents = (n: number) => Math.round(n * 100)

let seq = 0
function record(
  kind: 'expense' | 'settlement',
  paidBy: string,
  shares: Record<string, number>,
  opts: { currency?: Currency; status?: ApprovalStatus; title?: string; paidAt?: string } = {},
): LedgerRecord {
  const id = `r${++seq}`
  const amount = cents(Object.values(shares).reduce((a, b) => a + b, 0)) / 100
  return {
    id, kind, amount,
    title: opts.title ?? id,
    currency: opts.currency ?? 'TWD',
    paid_by: paidBy,
    paid_at: opts.paidAt ?? '2026-07-01T04:00:00Z',
    created_at: new Date(seq * 1000).toISOString(),
    expense_splits: Object.entries(shares).map(([user_id, share]) => ({
      expense_id: id, user_id, amount: share, approval_status: opts.status ?? 'approved',
    })),
  }
}
const spend = (paidBy: string, shares: Record<string, number>, opts = {}) => record('expense', paidBy, shares, opts)
const repay = (from: string, to: string, amount: number, opts = {}) => record('settlement', from, { [to]: amount }, opts)

const view = (records: LedgerRecord[], meId = 'me', rate = 1, memberIds = ['me', 'mei', 'fen', 'ming']) =>
  buildSettlementView({ records, memberIds, meId, foreignCurrency: rate === 1 ? null : 'JPY', exchangeRate: rate })

const of = (v: SettlementView, userId: string) => v.breakdowns.find(b => b.userId === userId)!

/**
 * The balance page's transfers before amounts were made whole, copied verbatim
 * (algorithm included) so any later change to who pays whom shows up here.
 */
function legacyTransfers(records: LedgerRecord[], rate: number) {
  const counted = records.filter(countsTowardBalance)
  const netMap = new Map<string, number>()
  for (const expense of counted) {
    const paid = convertToTWD(expense.amount, expense.currency, rate)
    netMap.set(expense.paid_by, (netMap.get(expense.paid_by) ?? 0) + paid)
  }
  for (const split of counted.flatMap(e => e.expense_splits)) {
    const expense = counted.find(e => e.id === split.expense_id)!
    const owed = convertToTWD(split.amount, expense.currency, rate)
    netMap.set(split.user_id, (netMap.get(split.user_id) ?? 0) - owed)
  }
  const balances = Array.from(netMap.entries()).map(([userId, netTWD]) => ({ userId, netTWD }))

  const EPSILON = 0.005
  const transfers: { from: string; to: string; amountTWD: number }[] = []
  const credits = balances.filter(b => b.netTWD > EPSILON).sort((a, b) => b.netTWD - a.netTWD).map(b => ({ ...b }))
  const debts = balances.filter(b => b.netTWD < -EPSILON).sort((a, b) => a.netTWD - b.netTWD).map(b => ({ ...b }))
  let ci = 0, di = 0
  while (ci < credits.length && di < debts.length) {
    const amount = Math.min(credits[ci].netTWD, -debts[di].netTWD)
    transfers.push({ from: debts[di].userId, to: credits[ci].userId, amountTWD: Math.round(amount * 100) / 100 })
    credits[ci].netTWD -= amount
    debts[di].netTWD += amount
    if (credits[ci].netTWD < EPSILON) ci++
    if (-debts[di].netTWD < EPSILON) di++
  }
  return transfers
}

/** The invariants every ledger must hold. `tailCents`: rounding left by foreign-currency conversion. */
function expectConsistent(records: LedgerRecord[], v: SettlementView, rate = 1, tailCents = 0) {
  const counted = records.filter(countsTowardBalance)
  const existing = new Map(
    calculateNetBalances(counted, counted.flatMap(r => r.expense_splits), rate).map(n => [n.userId, n.netTWD]),
  )
  for (const id of existing.keys()) expect(v.breakdowns.map(b => b.userId)).toContain(id)

  for (const b of v.breakdowns) {
    // Broken-down net = the existing calculation, to the cent
    expect(cents(b.netTWD)).toBe(cents(existing.get(b.userId) ?? 0) + 0)
    expect(cents(b.netTWD)).toBe(cents(b.paidTWD) - cents(b.shareTWD) + cents(b.sentTWD) - cents(b.receivedTWD))
    // The lines on screen really do subtract down to the result
    const terms = repaymentTerms(b)
    const shown = terms.slice(0, -1).reduce((sum, t) => sum + (t.sign === '−' ? -1 : 1) * cents(t.amountTWD), 0)
    expect(Math.abs(shown)).toBe(cents(terms.at(-1)!.amountTWD))
    // Listed expenses add up to 該分攤的費用
    expect(b.shares.reduce((sum, s) => sum + cents(s.shareTWD), 0)).toBe(cents(b.shareTWD))
    // Net = this person's transfers and less than NT$1, more only for what conversion made up
    const moved = v.transfers.reduce((sum, t) => sum
      + (t.to === b.userId ? cents(t.amountTWD) : 0) - (t.from === b.userId ? cents(t.amountTWD) : 0), 0)
    const left = cents(b.netTWD) - moved
    expect(left).toBe(cents(b.tailTWD) + 0)
    expect(cents(terms.at(-1)!.amountTWD)).toBe(Math.abs(moved === 0 ? cents(b.netTWD) : moved))
    expect(Math.abs(left)).toBeLessThan(100 + tailCents)
  }
  const total = v.breakdowns.reduce((sum, b) => sum + cents(b.netTWD), 0)
  expect(Math.abs(total)).toBeLessThanOrEqual(tailCents)

  for (const t of v.transfers) expect(Number.isInteger(t.amountTWD) && t.amountTWD > 0).toBe(true)
  if ([...existing.values()].some(n => cents(n) % 100 !== 0)) return
  // Nothing to round: same algorithm as before; only equal amounts now pair in a fixed order (splits by member)
  const ordered = records.map(r => ({ ...r, expense_splits: [...r.expense_splits].sort((x, y) => x.user_id.localeCompare(y.user_id)) }))
  expect(v.transfers).toEqual(legacyTransfers(ordered, rate))
}

describe('settlement view: who gives whom', () => {
  it('me paying two people', () => {
    const records = [spend('mei', { me: 2000 }), spend('fen', { me: 837 })]
    const v = view(records)
    expect(v.mine).toEqual([
      { from: 'me', to: 'mei', amountTWD: 2000, pendingTWD: 0, remainingTWD: 2000, overTWD: 0, waitFor: [], recount: false },
      { from: 'me', to: 'fen', amountTWD: 837, pendingTWD: 0, remainingTWD: 837, overTWD: 0, waitFor: [], recount: false },
    ])
    expect(v.others).toEqual([])
    expect(v.status).toBe('open')
    expectConsistent(records, v)
  })

  it('me receiving from two people, with someone else\'s transfer kept apart', () => {
    const records = [spend('me', { mei: 850, fen: 837 }), spend('ming', { fen: 100 })]
    const v = view(records)
    expect(v.mine.every(r => r.to === 'me')).toBe(true)
    expect(v.mine).toHaveLength(2)
    expect(v.others.map(r => [r.from, r.to])).toEqual([['mei', 'ming']])
    expect([...v.mine, ...v.others].map(r => r.amountTWD).sort()).toEqual(v.transfers.map(t => t.amountTWD).sort())
    expectConsistent(records, v)
  })

  it('equal amounts keep the order of the records, as before', () => {
    const records = [spend('mei', { me: 100 }), spend('fen', { ming: 100 })]
    const v = view(records)
    expect(v.transfers.map(t => [t.from, t.to])).toEqual([['me', 'mei'], ['ming', 'fen']])
    expectConsistent(records, v)
  })

  it('part already paid back', () => {
    const records = [spend('fen', { me: 1350, fen: 500 }), repay('me', 'fen', 500)]
    const v = view(records)
    expect(of(v, 'me')).toMatchObject({ paidTWD: 0, shareTWD: 1350, sentTWD: 500, receivedTWD: 0, netTWD: -850 })
    expect(v.mine[0]).toMatchObject({ amountTWD: 850, remainingTWD: 850, pendingTWD: 0 })
    expectConsistent(records, v)
  })

  it('part already received', () => {
    const records = [spend('me', { me: 1813, ming: 2187 }), repay('ming', 'me', 500)]
    const v = view(records)
    expect(of(v, 'me')).toMatchObject({ paidTWD: 4000, shareTWD: 1813, sentTWD: 0, receivedTWD: 500, netTWD: 1687 })
    expectConsistent(records, v)
  })

  it('pending money is not deducted, and is shown apart from what remains', () => {
    const records = [spend('mei', { me: 2837 }), repay('me', 'mei', 1000, { status: 'pending' })]
    const v = view(records)
    expect(of(v, 'me')).toMatchObject({ sentTWD: 0, netTWD: -2837 })
    expect(v.transfers).toEqual([{ from: 'me', to: 'mei', amountTWD: 2837 }])
    expect(v.mine).toEqual([{ from: 'me', to: 'mei', amountTWD: 2837, pendingTWD: 1000, remainingTWD: 1837, overTWD: 0, waitFor: [], recount: false }])
    expectConsistent(records, v)
  })

  it('fully pending: nothing remains to be paid, but nobody is settled yet', () => {
    const records = [spend('mei', { me: 2837 }), repay('me', 'mei', 2837, { status: 'pending' })]
    const v = view(records)
    expect(v.mine[0]).toMatchObject({ pendingTWD: 2837, remainingTWD: 0 })
    expect(v.status).toBe('open')
    expectConsistent(records, v)
  })

  it('a pending payment with no matching transfer still shows, and blocks 大家都結清了', () => {
    const records = [spend('me', { me: 100 }), repay('me', 'mei', 300, { status: 'pending' })]
    const v = view(records)
    expect(v.transfers).toEqual([])
    expect(v.mine).toEqual([{ from: 'me', to: 'mei', amountTWD: 0, pendingTWD: 300, remainingTWD: 0, overTWD: 300, waitFor: [], recount: true }])
    expect(v.status).toBe('open')
    expectConsistent(records, v)
  })

  it('exactly even', () => {
    const records = [spend('me', { me: 50, mei: 50 }), spend('mei', { me: 50, mei: 50 })]
    const v = view(records)
    expect(of(v, 'me').netTWD).toBe(0)
    expect(v.status).toBe('allSettled')
    expectConsistent(records, v)
  })

  it('me settled while others are not', () => {
    const records = [spend('ming', { fen: 650 })]
    const v = view(records)
    expect(v.status).toBe('meSettled')
    expect(v.mine).toEqual([])
    expect(v.others).toHaveLength(1)
    expectConsistent(records, v)
  })

  it('someone who never paid anything starts from their share', () => {
    const records = [spend('me', { me: 300, mei: 300 })]
    const v = view(records)
    expect(paidAheadTWD(of(v, 'mei'))).toBe(-300)
    // A member with no records at all is still listed, at zero
    expect(of(v, 'ming')).toMatchObject({ paidTWD: 0, shareTWD: 0, netTWD: 0 })
    expectConsistent(records, v)
  })

  it('a guest is like anyone else: payer, sharer and repayer', () => {
    const guest = '9f1c2b7e-0000-4000-8000-00000000abcd'
    const records = [
      spend('me', { me: 100, [guest]: 100 }), spend(guest, { me: 45, [guest]: 45 }), repay(guest, 'me', 20),
    ]
    const v = view(records, 'me', 1, ['me', guest])
    expect(v.mine).toEqual([{ from: guest, to: 'me', amountTWD: 35, pendingTWD: 0, remainingTWD: 35, overTWD: 0, waitFor: [], recount: false }])
    expectConsistent(records, v)
  })

  it('foreign currency: conversion tails stay visible instead of breaking the sum', () => {
    // 1000 JPY @0.2187 = 218.70, but three converted shares add up to 218.71
    const records = [spend('me', { me: 334, mei: 333, fen: 333 }, { currency: 'JPY' })]
    const v = view(records, 'me', 0.2187)
    expect(of(v, 'me').paidTWD).toBe(218.7)
    expectConsistent(records, v, 0.2187, 2)
    // What rounding leaves adds up to it, never silently dropped
    const sum = (key: 'tailTWD' | 'netTWD') => v.breakdowns.reduce((total, b) => total + cents(b[key]), 0)
    expect(sum('netTWD')).toBe(-1)
    expect(sum('tailTWD')).toBe(-1)
  })

  it('no expenses at all is not "everyone settled"', () => {
    const v = view([])
    expect(v.status).toBe('empty')
    expectConsistent([], v)
  })

  it('an expense refused before 0028 stays out, and alone does not mean settled', () => {
    const refused = spend('mei', { me: 500 }, { status: 'rejected' })
    expect(view([refused]).status).toBe('empty')
    expect(view([refused]).hasExcludedExpenses).toBe(true)

    const records = [refused, spend('mei', { me: 80 }), repay('me', 'mei', 80, { status: 'rejected' })]
    const v = view(records)
    expect(of(v, 'me')).toMatchObject({ shareTWD: 80, sentTWD: 0, netTWD: -80 })
    expect(of(v, 'me').shares).toHaveLength(1)
    expect(v.mine[0].pendingTWD).toBe(0)
    expectConsistent(records, v)
  })
})

describe('settlement view: details', () => {
  it('puts me first and keeps the other members in order', () => {
    expect(view([], 'fen').breakdowns.map(b => b.userId)).toEqual(['fen', 'me', 'mei', 'ming'])
  })

  const math = (v: SettlementView, id: string) => repaymentTerms(of(v, id)).map(t => `${t.sign}${t.label} ${t.amountTWD}`).join(' ')

  it('原本少付 − 已還 ＝ 還要付, and the same from the other side', () => {
    const v = view([spend('mei', { me: 2000 }), repay('me', 'mei', 800)])
    expect(math(v, 'me')).toBe('原本少付 2000 −已還 800 ＝還要付 1200')
    expect(math(v, 'mei')).toBe('原本多付 2000 −已收到還款 800 ＝還能收回 1200')
  })

  it('says so when a repayment was too much, or nothing was owed', () => {
    const v = view([spend('mei', { me: 100, mei: 0 }), repay('me', 'mei', 250)])
    expect(math(v, 'me')).toBe('原本少付 100 −已還 250 ＝還能收回 150')
    expect(math(v, 'mei')).toBe('原本多付 100 −已收到還款 250 ＝還要付 150')
    expect(math(view([repay('me', 'mei', 50)]), 'me')).toBe('原本打平 0 ＋還給別人 50 ＝還能收回 50')
    expect(math(view([spend('mei', { me: 100 }), repay('me', 'mei', 100)]), 'me')).toBe('原本少付 100 −已還 100 ＝剛好打平 0')
  })

  it('groups by receiver, mine first, and never counts pending money as received', () => {
    const v = view([
      spend('ming', { fen: 5000 }), spend('mei', { me: 900, guest: 300 }),
      repay('me', 'mei', 400, { status: 'pending' }), repay('fen', 'ming', 5000, { status: 'pending' }),
    ], 'me', 1, ['me', 'mei', 'fen', 'ming', 'guest'])
    expect(flowGroups([...v.others, ...v.mine], 'me').map(g => [g.to, g.rows.map(r => r.from), g.remainingTWD, g.pendingTWD])).toEqual([
      ['mei', ['me', 'guest'], 800, 400],
      ['ming', ['fen'], 0, 5000],
    ])
  })

  it('an unreadable amount stops the page instead of looking settled', () => {
    for (const bad of [NaN, null as unknown as number, undefined as unknown as number]) {
      const row = spend('mei', { me: 100 })
      expect(() => view([{ ...row, amount: bad }])).toThrow('Unreadable')
      expect(() => view([{ ...row, expense_splits: [{ ...row.expense_splits[0], amount: bad }] }])).toThrow('Unreadable')
    }
  })

  it('lists each shared expense newest first, with title, date and that person\'s share', () => {
    const v = view([
      spend('mei', { me: 100 }, { title: '晚餐', paidAt: '2026-07-01T04:00:00Z' }),
      spend('mei', { me: 1000 }, { title: '車票', paidAt: '2026-07-03T04:00:00Z', currency: 'JPY' }),
      spend('mei', { fen: 70 }, { title: '與我無關' }),
    ], 'me', 0.2)
    expect(of(v, 'me').shares).toMatchObject([
      { title: '車票', paidAt: '2026-07-03T04:00:00Z', shareTWD: 200, amount: 1000, currency: 'JPY' },
      { title: '晚餐', paidAt: '2026-07-01T04:00:00Z', shareTWD: 100, amount: 100, currency: 'TWD' },
    ])
  })

  it('total spending leaves repayments out', () => {
    expect(view([spend('mei', { me: 100 }), repay('me', 'mei', 40)]).totalSpendTWD).toBe(100)
  })
})

describe('random ledgers', () => {
  // Deterministic PRNG (mulberry32) so a failure can be replayed
  const prng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }

  it('asks nobody for more, and promises nobody anything else, than is right once everything pending is confirmed', () => {
    let [waits, recounts] = [0, 0]
    for (let seed = 1; seed <= 400; seed++) {
      const rnd = prng(seed)
      const int = (n: number) => Math.floor(rnd() * n)
      const ids = Array.from({ length: 3 + int(5) }, (_, i) => `u${i}`)
      const records = Array.from({ length: 3 + int(10) }, () => {
        const from = int(ids.length)
        const to = ids[(from + 1 + int(ids.length - 1)) % ids.length]
        const amount = 1 + int(3000)
        return rnd() < 0.4 ? repay(ids[from], to, amount, { status: rnd() < 0.7 ? 'pending' : 'approved' }) : spend(ids[from], { [to]: amount })
      })
      const now = view(records, 'u0', 1, ids)
      const rows = [...now.mine, ...now.others]
      const later = view(records.map(r => ({ ...r, expense_splits: r.expense_splits.map(s => ({ ...s, approval_status: 'approved' as const })) })), 'u0', 1, ids)
      for (const { userId, netTWD } of later.breakdowns) {
        const total = (list: typeof rows) => list.reduce((s, r) => s + r.remainingTWD, 0)
        const asked = rows.filter(r => r.from === userId && r.waitFor.length === 0)
        expect(total(asked), `seed ${seed} ${userId} pays`).toBeLessThanOrEqual(Math.max(0, -netTWD) + 0.001)
        const receives = rows.filter(r => r.to === userId)
        if (receives.some(r => r.recount)) recounts++
        else if (receives.length > 0) expect(total(receives), `seed ${seed} ${userId} receives`).toBeCloseTo(Math.max(0, netTWD), 2)
      }
      waits += rows.filter(r => r.waitFor.length > 0).length
    }
    expect(Math.min(waits, recounts)).toBeGreaterThan(100)
  })

  it('2000 ledgers, all invariants', () => {
    let withTransfers = 0
    for (let seed = 1; seed <= 2000; seed++) {
      const rnd = prng(seed)
      const int = (n: number) => Math.floor(rnd() * n)
      const ids = Array.from({ length: 2 + int(7) }, (_, i) => `u${i}`)
      const foreign = seed % 2 === 0
      const rate = foreign ? Math.round((0.01 + rnd() * 35) * 10000) / 10000 : 1
      const statuses: ApprovalStatus[] = ['approved', 'approved', 'approved', 'pending', 'rejected']
      let conversions = 0
      const records = Array.from({ length: int(25) }, () => {
        const currency: Currency = foreign && rnd() < 0.7 ? (seed % 4 === 0 ? 'JPY' : 'USD') : 'TWD'
        const amount = currency === 'JPY' ? 1 + int(90000) : seed % 8 === 1 ? 1 + int(9000) : (1 + int(900000)) / 100
        const status = statuses[int(statuses.length)]
        if (rnd() < 0.25) {
          const from = int(ids.length)
          const to = (from + 1 + int(ids.length - 1)) % ids.length
          return repay(ids[from], ids[to], amount, { currency, status })
        }
        const sharers = ids.filter(() => rnd() < 0.6)
        if (sharers.length === 0) sharers.push(ids[0])
        if (currency !== 'TWD') conversions += sharers.length + 1
        const parts = splitEqually(amount, sharers.length, currency)
        return spend(ids[int(ids.length)], Object.fromEntries(sharers.map((id, i) => [id, parts[i]])), { currency, status })
      })
      const v = view(records, ids[int(ids.length)], rate, ids)
      expectConsistent(records, v, rate, Math.ceil(conversions / 2))
      if (v.transfers.length > 0) withTransfers++
    }
    expect(withTransfers).toBeGreaterThan(1500)
  })
})
