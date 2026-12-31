import { describe, expect, it } from 'vitest'
import type { ApprovalStatus, Currency } from '@/types/database'
import { allSettledNotices, type NoticeRecord } from '@/lib/notify'
import { buildSettlementView, selfWaiting, type LedgerRecord } from '@/lib/utils/settlement-view'

/** A repayment to oneself (left by a merge) changes nothing but the list of repayments: not NT$1, and not who pays whom. */
const IDS = ['a', 'b', 'c', 'd']
const STATUSES = ['pending', 'approved', 'rejected'] as const

let seq = 0
type Row = LedgerRecord & NoticeRecord
function row(kind: 'expense' | 'settlement', from: string, shares: Record<string, number>, status: ApprovalStatus = 'approved', currency: Currency = 'TWD', at = ++seq): Row {
  const id = `r${String(++seq).padStart(8, '0')}`
  return {
    id, kind, currency, trip_id: 't1', created_by: from, title: 'x', paid_by: from, paid_at: '2026-07-01T04:00:00Z', created_at: new Date(at * 1000).toISOString(),
    amount: Object.values(shares).reduce((sum, n) => sum + n, 0),
    expense_splits: Object.entries(shares).map(([user_id, amount]) => ({ expense_id: id, user_id, amount, approval_status: status })),
  }
}
const spend = (from: string, shares: Record<string, number>, currency?: Currency) => row('expense', from, shares, 'approved', currency)
const repay = (from: string, to: string, amount: number, status?: ApprovalStatus, currency?: Currency, at?: number) => row('settlement', from, { [to]: amount }, status, currency, at)

const viewOf = (records: LedgerRecord[], meId = 'a', exchangeRate: number | null = 0.2187) =>
  buildSettlementView({ records, memberIds: IDS, meId, foreignCurrency: 'JPY', exchangeRate })
/** Everything but the list of repayments */
const amounts = (...args: Parameters<typeof viewOf>) => ({ ...viewOf(...args), payments: null })
const asks = (records: LedgerRecord[]) => viewOf(records).transfers.map(t => `${t.from}>${t.to} ${t.amountTWD}`)

describe('known ledgers', () => {
  it.each(IDS)('two people 0.60 short are asked for a dollar each, also after a repayment of %s to themselves', id => {
    const records = [spend('a', { b: 0.6, c: 0.6 })]
    const before = asks(records)
    expect(before).toEqual(['b>a 1', 'c>a 1'])
    for (const status of STATUSES) for (const at of [0, undefined]) {
      expect(asks([...records, repay(id, id, 500, status, 'TWD', at)])).toEqual(before)
    }
  })
  it('people who owe the same are paired in the same order, also when it is the oldest record', () => {
    const records = [spend('a', { b: 50, c: 50 }), spend('d', { b: 50, c: 50 })]
    expect(asks([...records, repay('c', 'c', 10, 'approved', 'TWD', 0)])).toEqual(asks(records))
  })
  it('less than NT$1 left: open or settled the same, waiting, confirmed or deleted', () => {
    const records = [spend('a', { b: 0.6 })]
    expect(asks(records)).toEqual(['b>a 1'])
    for (const id of IDS) for (const status of STATUSES) {
      const more = [...records, repay(id, id, 100, status), repay(id, id, 0.4, status)]
      expect(asks(more)).toEqual(['b>a 1'])
      expect(viewOf(more).status).toBe('open')
    }
    // A real repayment does make them done
    expect(viewOf([spend('a', { b: 100.6 }), repay('b', 'a', 100), repay('b', 'b', 7)]).status).toBe('allSettled')
  })
  it('a foreign one does not turn a TWD ledger without a rate from whole dollars into cents', () => {
    const records = [spend('a', { b: 100.4 })]
    for (const status of STATUSES) expect(amounts([...records, repay('a', 'a', 900, status, 'JPY')], 'a', null)).toEqual(amounts(records, 'a', null))
    expect(asks(records)).toEqual(['b>a 100'])
  })
  it('one that lost its receiver is no repayment to oneself: counts for the rate as before', () => {
    const lost = { ...repay('a', 'a', 900, 'approved', 'JPY'), expense_splits: [] }
    expect(viewOf([spend('a', { b: 100.4 }), lost], 'a', null).transfers).toEqual([{ from: 'b', to: 'a', amountTWD: 100.4 }])
  })
  it('the words about what is left over stay', () => {
    const records = [spend('a', { b: 100.4 }), repay('b', 'a', 100)]
    expect(viewOf(records).leftoverText).toBe('剩下 NT$0.40，是取整數的零頭，不用處理')
    expect(amounts([...records, repay('a', 'a', 300, 'approved', 'JPY')])).toEqual(amounts(records))
  })
  it('an unreadable one still gives no page', () => {
    expect(() => viewOf([repay('a', 'a', NaN)])).toThrow('Unreadable')
  })
})

it('stays in the list of repayments, and is counted as waiting for whom it waits', () => {
  const { payments } = viewOf([repay('a', 'a', 1, 'pending'), repay('a', 'a', 2, 'pending', 'JPY'), repay('b', 'b', 3, 'pending'), repay('a', 'a', 4), repay('b', 'b', 5, 'rejected'), repay('a', 'b', 6, 'pending')])
  expect(payments).toHaveLength(6)
  expect([selfWaiting(payments, 'a'), selfWaiting(payments, 'b'), selfWaiting(payments, 'c')]).toEqual([{ mine: 2, others: 1 }, { mine: 1, others: 2 }, { mine: 0, others: 3 }])
})

it('random ledgers: with and without, every field and the notice 全部結清 (but for a word on what waits) are the same', () => {
  let random = 11
  const int = (n: number) => (random = (random * 48271) % 2147483647) % n
  const members = new Map(IDS.map(id => [id, { name: id, reachable: true }]))
  const seen = { cents: 0, settled: 0, several: 0 }
  for (let round = 0; round < 1500; round++) {
    const records = Array.from({ length: 1 + int(6) }, () => {
      const from = int(4), currency = int(4) === 0 ? 'JPY' as const : 'TWD' as const
      const amount = () => (currency === 'JPY' ? 1 + int(900) : (1 + int(30000)) / 100)
      if (int(3) === 0) return repay(IDS[from], IDS[(from + 1 + int(3)) % 4], amount(), STATUSES[int(3)], currency)
      return spend(IDS[from], Object.fromEntries(IDS.filter((id, i) => i === from || int(3) > 0).map(id => [id, amount()])), currency)
    })
    // Now and then pay everything that is asked, to get to the edge of settled
    if (int(3) === 0) records.push(...viewOf(records).transfers.map(t => repay(t.from, t.to, t.amountTWD)))
    const me = IDS[int(4)]
    const own = Array.from({ length: 1 + int(3) }, () => {
      const id = IDS[int(4)]
      return repay(id, id, (1 + int(50000)) / 100, STATUSES[int(3)], int(2) ? 'JPY' : 'TWD', int(2) ? 0 : undefined)
    })
    const last = repay('a', 'b', 1)
    for (const rate of [0.2187, null]) {
      const before = amounts(records, me, rate)
      expect(amounts([...records, ...own], me, rate)).toEqual(before)
      const told = (rows: Row[]) => allSettledNotices('a', last, { name: 'x', foreign_currency: 'JPY', exchange_rate: rate, records: rows }, members)
      // Only the end of the text knows that one waits: it says nothing about confirmations then
      const waits = own.some(r => r.expense_splits[0].approval_status === 'pending')
      const without = told(records)?.map(n => ({ ...n, payload: { ...n.payload, body: waits ? n.payload.body.replace('未付或待確認', '未付') : n.payload.body } }))
      expect(told([...records, ...own]) ?? undefined).toEqual(without)
      if (before.status === 'allSettled') seen.settled++
    }
    if (records.some(r => r.amount % 1 !== 0)) seen.cents++
    if (own.length > 1) seen.several++
  }
  expect(Math.min(...Object.values(seen))).toBeGreaterThan(100)
})
