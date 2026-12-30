import { createClient, getAuthUser } from '@/lib/supabase/server'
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
  settlement: {
    id: string
    amount: number
    currency: Currency
    paid_at: string
    trip_id: string
    paid_by: string
    trip: { name: string } | null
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

  const { data, error } = await supabase
    .from('expense_splits')
    .select(`
      settlement:expenses!inner(
        id, amount, currency, paid_at, trip_id, paid_by,
        trip:trips!inner(name),
        payer:profiles!paid_by(display_name)
      )
    `)
    .eq('user_id', user.id)
    .eq('approval_status', 'pending')
    .eq('settlement.kind', 'settlement')

  if (error) {
    console.error('Failed to load pending settlements', error)
    throw new Error('無法載入待確認的還款')
  }

  return ((data ?? []) as unknown as Row[])
    .flatMap(({ settlement: s }) => s ? [{
      id: s.id,
      tripId: s.trip_id,
      tripName: s.trip?.name ?? '帳本',
      amount: s.amount,
      currency: s.currency,
      paidAt: s.paid_at,
      payerName: s.payer?.display_name ?? '未知',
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
