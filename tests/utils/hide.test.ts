import { describe, expect, it } from 'vitest'
import { formatActivityText } from '@/lib/utils/activity'
import { activitySeen, HIDDEN_TITLE, ledgerSeen, nameSeen, NOTHING_KNOWN, titlesIn, toHidden, toKnown, tripSeen } from '@/lib/utils/hide'
import { buildSettlementView, type LedgerRecord } from '@/lib/utils/settlement-view'
import type { ActivityEvent } from '@/types/database'

const [A, B, C] = ['aaaa', 'bbbb', 'cccc'].map(x => `${x}0000-0000-4000-8000-000000000000`)
const NOTHING = { blocked: [], members: [], expenses: [], trips: [], entries: [] }
const hides = (over: object) => toHidden({ ...NOTHING, ...over })
const blocksB = hides({ blocked: [{ id: B, since: '2027-01-01' }], members: [B] })

const person = (id: string, name: string) => ({ id, display_name: name, created_at: '', offline_trip_id: null, deleted_at: null })
const NAMES: Record<string, string> = { [A]: '甲名', [B]: '乙名', [C]: '丙名' }
let n = 0
const entry = (by: string, paidBy: string, amount: number, currency: string, shares: [string, number, string?][], kind = 'expense') => ({
  id: `e${++n}`, title: kind === 'settlement' ? '還款' : `標題${by === B ? '乙寫' : '別人'}${n}`, note: by === B ? '乙寫的備註' : '別人的備註', amount, currency, kind,
  created_by: by, paid_by: paidBy, paid_at: `2027-01-0${n}T00:00:00Z`, created_at: `2027-01-0${n}T00:00:00Z`, version: 1, payer: { id: paidBy, display_name: NAMES[paidBy] },
  expense_splits: shares.map(([user_id, share, approval_status = 'approved']) => ({ expense_id: `e${n}`, user_id, amount: share, approval_status })),
})
// Foreign money, one that cannot be divided, a repayment that counts and one that waits
const ledger = {
  trip: { id: 't1000000', name: '花蓮', created_by: A, foreign_currency: 'JPY', exchange_rate: 0.2137 },
  members: [A, B, C].map(id => ({ user_id: id, profiles: { ...person(id, NAMES[id]), avatar_url: `https://photo/${id}` } })),
  expenses: [
    entry(A, A, 1000, 'TWD', [[A, 334], [B, 333], [C, 333]]), entry(B, B, 1001, 'JPY', [[A, 333], [B, 334], [C, 334]]), entry(C, C, 300, 'TWD', [[A, 100], [B, 100], [C, 100]]),
    entry(B, C, 50, 'TWD', [[A, 50]]), entry(B, B, 120, 'TWD', [[A, 120]], 'settlement'), entry(B, B, 30, 'TWD', [[A, 30, 'pending']], 'settlement'),
  ],
}
const viewOf = (from: typeof ledger, meId: string) => buildSettlementView({
  records: from.expenses as unknown as LedgerRecord[], memberIds: from.members.map(m => m.user_id), meId, foreignCurrency: 'JPY', exchangeRate: from.trip.exchange_rate,
})
/** Without what was typed */
const numbers = (view: unknown) => JSON.stringify(view, (key, value) => (['title', 'note', 'hidden', 'payer'].includes(key) ? undefined : value))

describe('the ledger adds up the same', () => {
  const seen = ledgerSeen(blocksB, ledger)
  it.each([['who blocked', A], ['who was blocked', B], ['the third', C]])('%s: balances, transfers and what waits', (_, me) => {
    const before = viewOf(ledger, me)
    expect(JSON.stringify(before)).toContain('pending')
    expect(numbers(viewOf(seen, me))).toBe(numbers(before))
  })
  it('as many rows, in the same order, with the same amounts', () => {
    const bare = (l: typeof ledger) => l.expenses.map(({ id, amount, currency, paid_by, created_by, expense_splits }) => ({ id, amount, currency, paid_by, created_by, expense_splits }))
    expect(bare(seen)).toEqual(bare(ledger))
    expect(seen.members.map(m => m.user_id)).toEqual([A, B, C])
  })
  it('who blocked nobody gets every letter as it was', () => {
    const before = JSON.stringify(ledger)
    expect(JSON.stringify(ledgerSeen(hides({}), ledger))).toBe(before)
    expect(JSON.stringify(ledger)).toBe(before)
  })
})

describe('what is replaced', () => {
  it('blocked: no name, photo, title or note of theirs; everything of others stays', () => {
    const { members, expenses } = ledgerSeen(blocksB, ledger)
    const text = JSON.stringify({ members, expenses })
    for (const gone of ['乙名', '乙寫', `https://photo/${B}`]) expect(text).not.toContain(gone)
    for (const kept of ['甲名', '丙名', '標題別人1', '標題別人3', '別人的備註', `https://photo/${C}`]) expect(text).toContain(kept)
    expect(members[1].profiles).toMatchObject({ display_name: '已封鎖的成員 bbbb', hidden: true })
    expect(expenses[1]).toMatchObject({ title: HIDDEN_TITLE, note: null, hidden: true })
    expect(expenses[4].title).toBe('還款')
    expect(expenses[0]).toEqual(ledger.expenses[0])
  })
  it('reported: that expense; of a person only the name', () => {
    const { members, expenses } = ledgerSeen(hides({ members: [B], expenses: [ledger.expenses[2].id] }), ledger)
    expect(members[1].profiles.display_name).toBe('已檢舉的成員 bbbb')
    expect(expenses.map(e => e.title === HIDDEN_TITLE)).toEqual([false, false, true, false, false, false])
  })
  it('a ledger: reported, or made by whom I blocked', () => {
    expect(tripSeen(hides({ trips: ['t1000000'] }), ledger.trip).name).toBe('已檢舉的帳本 t100')
    expect(tripSeen(hides({ blocked: [{ id: A, since: '' }] }), ledger.trip).name).toBe('已封鎖的成員的帳本 t100')
    expect(tripSeen(blocksB, ledger.trip)).toBe(ledger.trip)
  })
  it('a deleted account is called what it is called for everybody', () => expect(nameSeen(blocksB, B, '已刪除使用者')).toBe('已刪除使用者'))
  it('cannot tell whose it is: an error, never shown', () => {
    const anonymous = { ...ledger.expenses[0], created_by: undefined }
    expect(() => ledgerSeen(blocksB, { ...ledger, expenses: [anonymous] as never })).toThrow()
    expect(() => tripSeen(blocksB, { ...ledger.trip, created_by: '' })).toThrow()
  })
  it.each([null, undefined, {}, [], { ...NOTHING, members: null }, { ...NOTHING, blocked: [{}] }])('a list that is none (%j): an error', row => expect(() => toHidden(row)).toThrow())
})

describe('the activity', () => {
  const log = (id: string, actor: string, action: string, details: object) => ({ id, action, actor_id: actor, actor: { display_name: NAMES[actor] }, created_at: '', details })
  const rows = [
    log('1', B, 'expense.created', { title: '乙寫的', amount: 5, currency: 'TWD' }),
    log('2', C, 'expense.approved', { title: '乙寫的', amount: 5, currency: 'TWD' }),
    log('3', C, 'expense.updated', { title: '丙寫的', old: { title: '丙舊的', note: '舊備註全文' }, new: { title: '丙寫的', note: '新備註全文' } }),
    log('4', A, 'member.unbound', { offline_name: '乙的舊名', user_id: B, merged: true, changed: [{ title: '乙寫的' }, { title: '丙寫的' }] }),
    log('5', C, 'member.added_offline', { name: '乙的舊名' }),
    log('6', C, 'member.added_offline', { name: '奶奶' }),
    log('7', C, 'expense.deleted', { title: '不確定誰寫的', amount: 5, currency: 'TWD' }),
  ]
  const known = { titles: ['丙寫的', '丙舊的'], offline: [], names: ['乙的舊名'] }
  const text = (list: typeof rows) => list.map(r => formatActivityText(r as unknown as ActivityEvent, r.actor.display_name, id => nameSeen(blocksB, id, NAMES[id]), r.actor_id)).join('\n')

  it('every title in it is asked about', () => expect(titlesIn(rows).sort()).toEqual(['不確定誰寫的', '丙寫的', '丙舊的', '乙寫的'].sort()))
  it('every entry is there; what may be of the blocked person is not', () => {
    const seen = activitySeen(blocksB, rows, known)
    expect(seen.map(r => r.id)).toEqual(rows.map(r => r.id))
    for (const all of [JSON.stringify(seen), text(seen)]) {
      for (const gone of ['乙', '不確定誰寫的', '備註全文']) expect(all).not.toContain(gone)
      for (const kept of ['丙寫的', '丙舊的', '奶奶', '丙名']) expect(all).toContain(kept)
    }
  })
  it('the text of a note goes to nobody, and the entry still says what happened', () => {
    const seen = activitySeen(hides({}), rows, NOTHING_KNOWN)
    expect(JSON.stringify(seen)).not.toContain('備註全文')
    expect(text(seen)).toBe(text(rows))
    expect(text([log('8', C, 'expense.updated', { title: 'x', old: { note: '有' }, new: { note: null } })])).toContain('移除了備註')
  })
  it('a reported entry says nothing that was typed, the others stay', () => {
    const seen = activitySeen(hides({ entries: ['6'] }), rows, { ...NOTHING_KNOWN, titles: titlesIn(rows) })
    expect(text([seen[5]])).not.toContain('奶奶')
    expect(text([seen[1]])).toContain('乙寫的')
  })

  const KID = 'dddd0000-0000-4000-8000-000000000000'
  const ofKid = (id: string) => [
    log('k1', C, 'member.added_offline', { offline_id: id, name: '難聽甲' }),
    log('k2', C, 'member.renamed_offline', { offline_id: id, old_name: '難聽甲', name: '難聽乙' }),
    log('k3', C, 'member.removed_offline', { offline_id: id, name: '難聽乙' }),
    log('k4', A, 'member.unbound', { offline_id: id, offline_name: '難聽乙', user_id: C }),
  ]
  const others = [log('o1', C, 'member.added_offline', { offline_id: 'eeee', name: '奶奶' }), log('o2', C, 'member.bound', { offline_name: '爺爺', user_id: C, merged: true })]
  // Taken over, the entries have the id of the account instead: of somebody hidden, or of somebody who is not
  it.each([['reported', hides({ members: [KID] }), KID], ['reported, then taken over', hides({ members: [KID] }), C], ['taken over by whom I blocked', blocksB, B]])('an offline member, %s: no entry says any name it had', (_, hidden, id) => {
    const seen = activitySeen(hidden, [...ofKid(id), ...others], { ...NOTHING_KNOWN, offline: [KID, id] })
    expect(JSON.stringify(seen)).not.toContain('難聽')
    expect(seen.map(r => 'hidden' in r)).toEqual([true, true, true, true, false, false])
    expect(text(seen)).toMatch(/丙名 將「已收起的名字」改名為「已收起的名字」[^]*奶奶[^]*爺爺/)
  })
  it('the entry of taking one over has no id of it: known by the name', () => {
    const bound = [log('b', C, 'member.bound', { offline_name: '難聽乙', user_id: C, merged: false }), ...others]
    const seen = activitySeen(hides({ members: [KID] }), bound, { ...NOTHING_KNOWN, offline: [KID, C], names: ['難聽乙'] })
    expect(text(seen)).toMatch(/綁定為「已收起的名字」[^]*奶奶[^]*爺爺/)
  })
  it('a repayment that was deleted: its title is ours and stays, any other does not', () => {
    const deleted = (title: string) => log('s', B, 'settlement.deleted', { title, amount: 5, currency: 'TWD', to_user: A })
    const [ours, theirs, expense] = activitySeen(blocksB, [deleted('還款'), deleted('乙改的'), log('e', B, 'expense.deleted', { title: '還款', amount: 5, currency: 'TWD' })], NOTHING_KNOWN)
    expect([ours, theirs, expense].map(r => (r.details as { title: string }).title)).toEqual(['還款', HIDDEN_TITLE, HIDDEN_TITLE])
    expect(ours).not.toHaveProperty('hidden')
  })
  it('the name of the ledger in an entry about its settings: not sent once anything is hidden', () => {
    const settings = [log('t', C, 'trip.info_updated', { name: '難聽的帳本' })]
    const seen = activitySeen(hides({ trips: ['t1000000'] }), settings, NOTHING_KNOWN)
    expect(JSON.stringify(seen)).not.toContain('難聽')
    expect(seen[0]).not.toHaveProperty('hidden')
    expect(activitySeen(hides({}), settings, NOTHING_KNOWN)).toEqual(settings)
  })
  it('who hides nothing gets every letter as it was', () => {
    const plain = [...ofKid(KID), ...others, log('s', B, 'settlement.deleted', { title: '還款' })]
    expect(JSON.stringify(activitySeen(hides({}), plain, NOTHING_KNOWN))).toBe(JSON.stringify(plain))
  })
  it.each([null, {}, { titles: [], names: [] }, { titles: [], offline: [], names: null }])('an answer without all three lists (%j): an error', answer => expect(() => toKnown(answer)).toThrow())
})
