import { describe, expect, it } from 'vitest'
import type { ApprovalStatus, Currency } from '@/types/database'
import { askedText, summarizeAmounts, type MergeChoice, type MergePreview } from '@/lib/utils/member-merge'
import { mergeAmounts } from '@/lib/utils/merge-amounts'
import { buildSettlementView, type LedgerRecord, type SettlementView } from '@/lib/utils/settlement-view'

/**
 * dad (臨時成員) is merged into wang. What the preview says is compared with the
 * balance page of the ledger after the merge, which `ledger` below makes from
 * the plain list of entries, without the code that is tested.
 */
type Entry = {
  kind: 'expense' | 'settlement'; from: string; currency: Currency
  /** In cents. A share that dad and wang both have is merged as `choice` says. */
  shares: Record<string, number>; status: Record<string, ApprovalStatus>; choice: MergeChoice
}
const NAME: Record<string, string> = { dad: 'wang' }
const now = (id: string) => NAME[id] ?? id
const isDouble = (e: Entry) => 'dad' in e.shares && 'wang' in e.shares
const sum = (shares: Record<string, number>) => Object.values(shares).reduce((a, b) => a + b, 0)

/** Equal for one person fewer; whoever had the most gets the rest. */
function resplit({ shares, currency }: Entry): Record<string, number> {
  const unit = currency === 'JPY' ? 100 : 1
  const [first, ...rest] = Object.keys(shares).filter(id => id !== 'dad').sort((a, b) => shares[b] - shares[a] || (a < b ? -1 : 1))
  const base = Math.floor(sum(shares) / (rest.length + 1) / unit) * unit
  return { [first]: sum(shares) - base * rest.length, ...Object.fromEntries(rest.map(id => [id, base])) }
}
function add({ shares }: Entry): Record<string, number> {
  const { dad, ...others } = shares
  return { ...others, wang: others.wang + dad }
}

function ledger(entries: Entry[], merged: boolean): LedgerRecord[] {
  return entries.map((e, i) => {
    const id = `r${String(i).padStart(4, '0')}`
    let { shares, status } = e
    if (merged && isDouble(e)) {
      shares = e.choice === 'add' ? add(e) : resplit(e)
      status = { ...status, wang: [status.wang, status.dad].includes('rejected') ? 'rejected' : status.wang }
    } else if (merged) {
      shares = Object.fromEntries(Object.entries(shares).map(([who, n]) => [now(who), n]))
      status = Object.fromEntries(Object.entries(status).map(([who, s]) => [now(who), s]))
    }
    return {
      id, kind: e.kind, currency: e.currency, title: id, paid_by: merged ? now(e.from) : e.from, amount: sum(e.shares) / 100,
      paid_at: '2026-07-01T04:00:00Z', created_at: `2026-07-01T04:00:00.${String(i).padStart(6, '0')}Z`,
      expense_splits: Object.entries(shares).map(([user_id, n]) => ({ expense_id: id, user_id, amount: n / 100, approval_status: status[user_id] })),
    }
  })
}
/** The part of preview_member_merge that is used */
function previewOf(entries: Entry[]): Pick<MergePreview, 'expenses' | 'choices'> {
  const doubles = ledger(entries, false).map((r, i) => ({ r, e: entries[i] })).filter(({ e }) => isDouble(e))
  return {
    choices: Object.fromEntries(doubles.map(({ r, e }) => [r.id, e.choice])),
    expenses: doubles.map(({ r, e }) => ({
      expense_id: r.id, title: r.title, amount: r.amount, currency: r.currency, paid_by: r.paid_by, paid_at: r.paid_at, counted: true, is_equal: true,
      shares: Object.entries(e.shares).map(([user_id, n]) => ({ user_id, before: n / 100, resplit: (resplit(e)[user_id] ?? 0) / 100, add: (add(e)[user_id] ?? 0) / 100 })),
    })),
  }
}

const all = (ids: string[], status: ApprovalStatus) => Object.fromEntries(ids.map(id => [id, status]))
const spend = (from: string, shares: Record<string, number>, over: Partial<Entry> = {}): Entry =>
  ({ kind: 'expense', from, currency: 'TWD', shares, status: all(Object.keys(shares), 'approved'), choice: 'resplit', ...over })
const repay = (from: string, to: string, cents: number, status: ApprovalStatus = 'approved', currency: Currency = 'TWD'): Entry =>
  ({ kind: 'settlement', from, currency, shares: { [to]: cents }, status: { [to]: status }, choice: 'add' })

const PEOPLE = ['me', 'wang', 'dad', 'mei', 'fen']
const preview = (entries: Entry[], exchangeRate: number | null = null, memberIds = PEOPLE) =>
  mergeAmounts({ records: ledger(entries, false), memberIds, exchangeRate, offlineId: 'dad', userId: 'wang', preview: previewOf(entries) })
/** 「who: before → after」 of everybody who changes */
const says = (entries: Entry[], rate?: number | null) => {
  const { changes, unchanged, absorbed } = summarizeAmounts(preview(entries, rate))
  return { changes: changes.map(c => `${c.userId}: ${c.before} → ${c.after}`), unchanged, absorbed, reopened: changes.filter(c => c.reopened).map(c => c.userId) }
}
const page = (entries: Entry[], merged: boolean, exchangeRate: number | null, meId = 'mei') =>
  buildSettlementView({ records: ledger(entries, merged), memberIds: PEOPLE.filter(id => !merged || id !== 'dad'), meId, foreignCurrency: 'JPY', exchangeRate })

describe('known ledgers', () => {
  it('nobody changes when a merge only moves records', () => {
    expect(says([spend('me', { mei: 10000, wang: 5000 })])).toEqual({ changes: [], unchanged: 4, absorbed: null, reopened: [] })
    expect(says([])).toEqual({ changes: [], unchanged: 4, absorbed: null, reopened: [] })
  })
  it('the account first, then in the order of joining; what the 臨時成員 had is named', () => {
    const dinner = { me: 10000, wang: 10000, dad: 10000, mei: 10000 }
    expect(says([spend('mei', dinner)])).toEqual({
      changes: ['wang: 要付 NT$100 → 要付 NT$133', 'me: 要付 NT$100 → 要付 NT$134', 'mei: 要收 NT$300 → 要收 NT$267'], unchanged: 1, absorbed: '要付 NT$100', reopened: [],
    })
    expect(says([spend('mei', dinner, { choice: 'add' })])).toEqual({
      changes: ['wang: 要付 NT$100 → 要付 NT$200'], unchanged: 3, absorbed: '要付 NT$100', reopened: [],
    })
  })
  it('a confirmed repayment between the two no longer makes them done: NT$1 for somebody else is said', () => {
    // The ledger that 「可能會差 NT$1」 was once written for
    const entries = [repay('wang', 'dad', 10000), spend('mei', { wang: 60 }), repay('dad', 'wang', 10000)]
    expect(says(entries)).toEqual({ changes: ['wang: 不用付也不用收 → 要付 NT$1', 'mei: 不用付也不用收 → 要收 NT$1'], unchanged: 2, absorbed: null, reopened: ['wang', 'mei'] })
  })
  it('foreign amounts are in TWD like on the page; without a rate as exact as there, with its warning', () => {
    const entries = [spend('mei', { me: 100000, dad: 33300 }, { currency: 'JPY' }), spend('me', { fen: 1050 })]
    expect(says(entries, 0.2187).changes).toEqual(['wang: 不用付也不用收 → 要付 NT$73'])
    expect(says(entries, null).absorbed).toBe('要付 NT$333')
    expect(says([spend('mei', { dad: 1050 }), ...entries], null).changes).toEqual(['wang: 不用付也不用收 → 要付 NT$343.50'])
    expect([preview(entries, 0.2187).rateMissing, preview(entries, null).rateMissing, preview([entries[1]], null).rateMissing]).toEqual([false, true, false])
  })
  it('the only foreign record becomes one to oneself: exact before, whole after, and the warning stays', () => {
    const entries = [spend('me', { mei: 10050 }), repay('dad', 'wang', 1000, 'approved', 'JPY')]
    expect(says(entries, null).changes).toEqual(expect.arrayContaining(['mei: 要付 NT$100.50 → 要付 NT$101']))
    expect(preview(entries, null).rateMissing).toBe(true)
  })
  it('a refused share keeps the expense out, a refused repayment as well', () => {
    const refused = spend('mei', { wang: 5000, dad: 5000 }, { status: { wang: 'approved', dad: 'rejected' } })
    expect(says([refused, repay('dad', 'mei', 700, 'rejected')])).toEqual({ changes: [], unchanged: 4, absorbed: null, reopened: [] })
  })
  it('what waits is named next to what is asked, and changes nothing by itself', () => {
    const debt = spend('mei', { me: 10000, dad: 3000 })
    expect(says([debt, repay('me', 'mei', 4000, 'pending')]).changes).toEqual(['wang: 不用付也不用收 → 要付 NT$30'])
    const [me, mei] = ['me', 'mei'].map(id => preview([debt, repay('me', 'mei', 4000, 'pending')]).people.find(p => p.userId === id)!)
    expect(askedText(me.before)).toBe('要付 NT$100（付出的 NT$40 等確認，還剩 NT$60）')
    expect(askedText(mei.before)).toBe('要收 NT$130（收到的 NT$40 等確認，還剩 NT$90）')
  })
  it('asks nobody to pay the rest while the page says to wait first', () => {
    // Before, mei owes wang; after, she owes me, and what she sent wang waits
    const entries = [spend('wang', { mei: 10000 }), spend('me', { dad: 10000 }), repay('mei', 'wang', 10000, 'pending')]
    const mei = preview(entries).people.find(p => p.userId === 'mei')!
    expect(askedText(mei.before)).toBe('要付 NT$100（付出的 NT$100 等確認）')
    expect(askedText(mei.after)).toBe('要付 NT$100（付出的 NT$100 等確認，確認後會重新計算）')
  })
  it('never guesses a share that the database did not name', () => {
    const entries = [spend('mei', { wang: 100, dad: 100, me: 100 })]
    const known = previewOf(entries)
    const work = (given: typeof known) => () => mergeAmounts({ records: ledger(entries, false), memberIds: PEOPLE, exchangeRate: null, offlineId: 'dad', userId: 'wang', preview: given })
    expect(work(known)).not.toThrow()
    expect(work({ ...known, expenses: [] })).toThrow('missing')
    expect(work({ ...known, choices: {} })).toThrow('missing')
    expect(work({ ...known, expenses: known.expenses.map(e => ({ ...e, shares: e.shares.filter(s => s.user_id !== 'me') })) })).toThrow('missing')
  })
})

// MERGE_ROUNDS=20000 for the long run
const ROUNDS = Number(process.env.MERGE_ROUNDS ?? 600)
const STATUSES = ['approved', 'approved', 'pending', 'rejected'] as const
const KINDS = ['whole', 'cents', 'foreign', 'no rate', 'less than NT$1'] as const

describe.each(KINDS)('random ledgers, %s', kind => {
  it('the preview says what the balance page says after the merge', { timeout: 120_000 }, () => {
    let random = 1 + KINDS.indexOf(kind)
    const int = (n: number) => (random = (random * 48271) % 2147483647) % n
    const pick = <T,>(list: readonly T[]) => list[int(list.length)]
    const rate = kind === 'foreign' ? 0.2187 : null
    const seen = { changes: 0, unchanged: 0, pending: 0, resplit: 0, add: 0, self: 0 }

    for (let round = 0; round < ROUNDS; round++) {
      const currency = () => ((kind === 'foreign' || kind === 'no rate') && int(3) === 0 ? 'JPY' as const : 'TWD' as const)
      const cents = (c: Currency) => (c === 'JPY' || kind === 'whole' ? (1 + int(900)) * 100 : 1 + int(30000))
      const entries: Entry[] = Array.from({ length: 1 + int(7) }, () => {
        const c = currency(), from = pick(PEOPLE)
        if (int(3) === 0) return repay(from, pick(PEOPLE.filter(id => id !== from)), cents(c), pick(STATUSES), c)
        const ids = PEOPLE.filter(() => int(3) > 0)
        const each = cents(c), equal = int(2) === 0
        const shares = Object.fromEntries((ids.length ? ids : ['dad']).map(id => [id, equal ? each : cents(c)]))
        const status = all(Object.keys(shares), 'approved')
        if (int(12) === 0) status[pick(Object.keys(shares))] = 'rejected'
        return spend(from, shares, { currency: c, status, choice: pick(['resplit', 'add'] as const) })
      })
      if (kind === 'less than NT$1') {
        // Only cents are left, and the two have repaid each other
        entries.length = 0
        const [payer, other] = [pick(['me', 'mei', 'wang', 'dad']), pick(['fen', 'mei', 'wang', 'dad'])]
        entries.push(spend(payer, { [other]: 1 + int(99) }), repay('wang', 'dad', 10000), repay('dad', 'wang', 10000 - int(2) * int(99)))
      }
      if (int(3) === 0) entries.push(...page(entries, false, rate).transfers.map(t => repay(t.from, t.to, Math.round(t.amountTWD * 100), pick(['approved', 'pending']))))

      const views = [page(entries, false, rate), page(entries, true, rate, pick(['me', 'wang', 'fen']))]
      const { people, absorbed } = preview(entries, rate)
      const { changes, unchanged } = summarizeAmounts({ people, absorbed, rateMissing: false })
      expect(people.map(p => p.userId)).toEqual(['wang', 'me', 'mei', 'fen'])
      expect(changes.length + unchanged).toBe(4)

      for (const { userId, before, after } of people) {
        const real = views.map(view => onPage(view, userId))
        for (const [said, is] of [[before, real[0]], [after, real[1]]] as const) {
          if (said.asked !== is.asked || said.sent !== is.sent || said.received !== is.received || (said.left !== null && said.left !== is.left)) {
            throw new Error(`${userId} in round ${round}: ${JSON.stringify({ said, is, entries })}`)
          }
        }
        const change = changes.find(c => c.userId === userId)
        const [was, will] = real.map(r => JSON.stringify([r.asked, r.sent, r.received]))
        if (!change && was !== will) throw new Error(`${userId} is said to stay the same in round ${round}: ${JSON.stringify(entries)}`)
        if (change) seen.changes++; else seen.unchanged++
        if (after.sent || after.received) seen.pending++
      }
      if (rate !== null || kind !== 'no rate') expect(people.every(p => Number.isInteger(p.before.asked) && Number.isInteger(p.after.asked))).toBe(true)
      if (JSON.stringify(absorbed.asked) !== JSON.stringify(onPage(views[0], 'dad').asked)) throw new Error(`dad in round ${round}`)
      for (const e of entries) {
        if (isDouble(e)) seen[e.choice]++
        if (e.kind === 'settlement' && now(e.from) === now(Object.keys(e.shares)[0])) seen.self++
      }
    }
    if (process.env.MERGE_ROUNDS) console.log(kind, ROUNDS, 'ledgers, 0 differ', JSON.stringify(seen))
    const { resplit: a, add: b, ...rest } = seen
    expect(Math.min(...Object.values(rest), ...(kind === 'less than NT$1' ? [] : [a, b]))).toBeGreaterThan(10)
  })
})

/** Read off the page's own data another way: the transfers, the list of repayments and the rows. */
function onPage(view: SettlementView, id: string) {
  const cents = (n: number) => Math.round(n * 100)
  const rows = [...view.mine, ...view.others]
  const net = (list: { from: string; to: string }[], of: (i: number) => number) => (list.reduce((s, t, i) => s + (t.to === id ? of(i) : 0) - (t.from === id ? of(i) : 0), 0) || 0) / 100
  const waiting = (side: 'from' | 'to') => rows.filter(r => r[side] === id).reduce((s, r) => s + cents(r.pendingTWD), 0) / 100
  return { asked: net(view.transfers, i => cents(view.transfers[i].amountTWD)), left: net(rows, i => cents(rows[i].remainingTWD)), sent: waiting('from'), received: waiting('to') }
}
