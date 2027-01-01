import { loadHidden } from '@/lib/hidden'
import { createClient, getAuthUser } from '@/lib/supabase/server'
import { nameSeen, tripSeen } from '@/lib/utils/hide'
import { isSelfRepayment } from '@/lib/utils/member-merge'
import type { Currency } from '@/types/database'

export type PendingSettlement = {
  id: string
  tripId: string
  tripName: string
  amount: number
  currency: Currency
  paidAt: string
  payerName: string
  /** I am the payer as well, since a merge */
  self: boolean
}

type Row = {
  expense_id: string
  settlement: {
    id: string
    amount: number
    currency: Currency
    paid_at: string
    trip_id: string
    paid_by: string
    trip: { name: string; created_by: string } | null
    payer: { display_name: string } | null
  } | null
}

/**
 * Settlements (還款) waiting for the current user, the receiver, to confirm.
 * Expenses are never listed: they count without anyone's approval (0028).
 * Same rule as get_pending_review_count, so the page and the badge agree.
 */
export async function getPendingSettlements(): Promise<PendingSettlement[]> {
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) return []

  // The database cuts a long list short without an error (max_rows), so each
  // answer comes with how many there were to give. Going on after the last id,
  // not after so many rows: what is confirmed meanwhile moves none out of sight.
  const rows: Row[] = []
  const hidden = await loadHidden()
  for (;;) {
    const query = supabase
      .from('expense_splits')
      .select(`
        expense_id,
        settlement:expenses!inner(
          id, amount, currency, paid_at, trip_id, paid_by,
          trip:trips!inner(name, created_by),
          payer:profiles!paid_by(display_name)
        )
      `, { count: 'exact' })
      .eq('user_id', user.id)
      .eq('approval_status', 'pending')
      .eq('settlement.kind', 'settlement')
      .order('expense_id')
    const last = rows.at(-1)
    const { data, error, count } = await (last ? query.gt('expense_id', last.expense_id) : query)
    if (error || count === null || (data.length === 0 && count > 0)) {
      console.error('Failed to load pending settlements', error ?? { got: data?.length, of: count })
      throw new Error('無法載入待確認的還款')
    }
    rows.push(...data as unknown as Row[])
    if (data.length === count) break
  }

  return rows
    .flatMap(({ settlement: s }) => s ? [{
      id: s.id,
      tripId: s.trip_id,
      tripName: s.trip ? tripSeen(hidden, { id: s.trip_id, ...s.trip }).name : '帳本',
      amount: s.amount,
      currency: s.currency,
      paidAt: s.paid_at,
      payerName: nameSeen(hidden, s.paid_by, s.payer?.display_name ?? '未知'),
      self: isSelfRepayment(s.paid_by, user.id),
    }] : [])
    .sort((a, b) => b.paidAt.localeCompare(a.paidAt))
}

/**
 * Lightweight badge query for the ledger list. The full review projection
 * joins trips, profiles, and every split; the startup screen only needs a
 * number, so keep that work inside Postgres and return one integer.
 */
export async function getPendingSettlementCount(): Promise<number> {
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) return 0

  const { data, error } = await supabase.rpc('get_pending_review_count')
  if (!error) return typeof data === 'number' ? data : Number(data ?? 0)

  // Keep deploys backward-compatible if application code reaches production
  // before the database migration. This path disappears once 0021 is applied.
  if (error.code === 'PGRST202' || error.code === '42883') {
    return (await getPendingSettlements()).length
  }

  console.error('Failed to load pending settlement count', error)
  throw new Error('無法載入待確認還款數量')
}
