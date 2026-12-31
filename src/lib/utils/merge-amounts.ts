import type { MergePreview } from './member-merge'
import { sumPendingIn, type Money } from './currency'
import { needsRate } from './daily-spend'
import { buildSettlementView, type LedgerRecord, type SettlementRow } from './settlement-view'

// What the balance page asks of everybody before a merge, and what it will ask
// after it. The page's own calculation runs twice: on the ledger as it is, and
// on the same ledger with the merge done to it.

/** One person on the balance page. In TWD; below 0 = to pay. */
export type Asked = {
  /** By the transfers, which only know confirmed money */
  asked: number
  /** Once the repayments that wait are confirmed; null = everybody is paired anew then */
  left: number | null
  /** Repayments that wait for a confirmation */
  sent: number
  received: number
  /** Instead of these two, as recorded: some of it is foreign and there is no rate */
  sentIn?: Money[]
  receivedIn?: Money[]
}

export type MergeAmounts = {
  /** Everybody but the 臨時成員: the account first, then in the order of joining */
  people: { userId: string; before: Asked; after: Asked }[]
  /** What the 臨時成員 had to pay or collect, now on the account */
  absorbed: Asked
  /** Foreign amounts are counted 1:1, which the balance page warns about: to look at, not to merge by */
  rateMissing: boolean
}

type Merge = { offlineId: string; userId: string; preview: Pick<MergePreview, 'expenses' | 'choices'> }

const round2 = (n: number) => Math.round(n * 100) / 100

/**
 * The records as merge_offline_member (0030, 0032) will leave them. Shares that
 * two people become one in are the database's own, never added up here; one that
 * it did not name is an error, not the old share.
 */
export function mergeRecords(records: LedgerRecord[], { offlineId, userId, preview }: Merge): LedgerRecord[] {
  const doubles = new Map(preview.expenses.map(e => [e.expense_id, e]))
  const renamed = (id: string) => (id === offlineId ? userId : id)
  return records.map(record => {
    const { id, expense_splits: splits } = record
    const paid_by = renamed(record.paid_by)
    const offline = splits.find(s => s.user_id === offlineId)
    if (!offline || !splits.some(s => s.user_id === userId)) {
      return { ...record, paid_by, expense_splits: splits.map(s => ({ ...s, user_id: renamed(s.user_id) })) }
    }
    const choice = preview.choices[id]
    return {
      ...record,
      paid_by,
      expense_splits: splits.filter(s => s !== offline).map(s => {
        const amount = doubles.get(id)?.shares.find(share => share.user_id === s.user_id)?.[choice]
        if (amount === undefined) throw new Error('A share after the merge is missing')
        // A refusal of either share stays: the expense must not start to count
        const refused = s.user_id === userId && offline.approval_status === 'rejected'
        return { ...s, amount, approval_status: refused ? 'rejected' as const : s.approval_status }
      }),
    }
  })
}

const total = (rows: SettlementRow[], key: 'amountTWD' | 'remainingTWD' | 'pendingTWD') => rows.reduce((sum, r) => sum + r[key], 0)

function askedOf(rows: SettlementRow[], userId: string): Asked {
  const [out, back] = [rows.filter(r => r.from === userId), rows.filter(r => r.to === userId)]
  const net = (key: 'amountTWD' | 'remainingTWD') => round2(total(back, key) - total(out, key))
  // As the page puts it: wait with paying, or with counting on what comes in
  const recount = out.some(r => r.waitFor.length > 0 || r.overTWD > 0) || back.some(r => r.recount)
  const [{ pendingIn: sentIn }, { pendingIn: receivedIn }] = [sumPendingIn(out), sumPendingIn(back)]
  return {
    asked: net('amountTWD'), left: recount ? null : net('remainingTWD'), sent: round2(total(out, 'pendingTWD')), received: round2(total(back, 'pendingTWD')),
    ...(sentIn && { sentIn }), ...(receivedIn && { receivedIn }),
  }
}

/** `memberIds`: everybody in the ledger, the 臨時成員 too, in the order of joining. */
export function mergeAmounts({ records, memberIds, exchangeRate, ...merge }: Merge & {
  records: LedgerRecord[]; memberIds: string[]; exchangeRate: number | null
}): MergeAmounts {
  const { offlineId, userId } = merge
  const merged = mergeRecords(records, merge)
  const viewOf = (rows: LedgerRecord[], ids: string[]) =>
    buildSettlementView({ records: rows, memberIds: ids, meId: userId, foreignCurrency: null, exchangeRate })
  const before = viewOf(records, memberIds)
  const after = viewOf(merged, memberIds.filter(id => id !== offlineId))
  const [rowsBefore, rowsAfter] = [before, after].map(view => [...view.mine, ...view.others])
  // The breakdowns also name whoever has a balance without being a member
  const ids = [...new Set([userId, ...memberIds, ...[before, after].flatMap(view => view.breakdowns.map(b => b.userId))])]
  return {
    people: ids.filter(id => id !== offlineId).map(id => ({ userId: id, before: askedOf(rowsBefore, id), after: askedOf(rowsAfter, id) })),
    absorbed: askedOf(rowsBefore, offlineId),
    rateMissing: needsRate(records, exchangeRate) || needsRate(merged, exchangeRate),
  }
}
