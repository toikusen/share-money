// src/lib/actions/expenses.ts
'use server'

import { createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { validateExpenseInput, validateSettlementInput } from '@/lib/utils/expenses'
import type { SplitInput, Currency } from '@/types/database'
import { sendPushToUsers } from '@/lib/push'
import { pushRecipients, expenseAddedPayload, settlementConfirmedPayload, settlementRejectedPayload, settlementRecordedPayload } from '@/lib/notify'
import { formatAmount } from '@/lib/utils/currency'
import { mapRpcError } from '@/lib/utils/rpc-error'

type SupabaseClient = Awaited<ReturnType<typeof createClient>>

/** Ids among `userIds` that are offline members (no account, nothing to notify). */
async function offlineIdsAmong(supabase: SupabaseClient, userIds: string[]): Promise<string[]> {
  if (userIds.length === 0) return []
  const { data } = await supabase
    .from('profiles')
    .select('id')
    .in('id', userIds)
    .not('offline_trip_id', 'is', null)
  return (data ?? []).map(p => p.id)
}

function normalizePaidAt(paidAt: string): string | null {
  const paidAtDate = new Date(paidAt)
  return paidAt && !Number.isNaN(paidAtDate.getTime()) ? paidAtDate.toISOString() : null
}

export async function createExpenseAction(params: {
  tripId: string
  title: string
  amount: number
  currency: Currency
  paidBy: string
  paidAt: string
  note?: string
  splits: SplitInput[]
}) {
  const { tripId, title, amount, currency, paidBy, paidAt, note, splits } = params

  const validationError = validateExpenseInput({ title, amount, splits })
  if (validationError) return { error: validationError }

  const paidAtIso = normalizePaidAt(paidAt)
  if (!paidAtIso) return { error: '請選擇付款時間' }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  const { data: expenseId, error } = await supabase.rpc('create_expense_with_splits', {
    p_trip_id: tripId,
    p_title: title.trim(),
    p_amount: amount,
    p_currency: currency,
    p_paid_by: paidBy,
    p_paid_at: paidAtIso,
    p_splits: splits,
    p_note: note ?? null,
  })

  if (error) return { error: mapRpcError(error) }

  if (user && expenseId) {
    const candidates = pushRecipients(splits, user.id)
    const recipients = pushRecipients(splits, user.id, await offlineIdsAmong(supabase, candidates))
    await sendPushToUsers(recipients, expenseAddedPayload(title.trim(), tripId))
  }

  revalidatePath(`/trips/${tripId}`)
  return { success: true }
}

export async function updateExpenseAction(params: {
  expenseId: string
  tripId: string
  title: string
  amount: number
  currency: Currency
  paidBy: string
  paidAt: string
  note?: string
  splits: SplitInput[]
}) {
  const { expenseId, tripId, title, amount, currency, paidBy, paidAt, note, splits } = params

  const validationError = validateExpenseInput({ title, amount, splits })
  if (validationError) return { error: validationError }

  const paidAtIso = normalizePaidAt(paidAt)
  if (!paidAtIso) return { error: '請選擇付款時間' }

  const supabase = await createClient()
  const { error } = await supabase.rpc('update_expense_with_splits', {
    p_expense_id: expenseId,
    p_title: title.trim(),
    p_amount: amount,
    p_currency: currency,
    p_paid_by: paidBy,
    p_paid_at: paidAtIso,
    p_splits: splits,
    p_note: note ?? null,
  })

  if (error) return { error: mapRpcError(error) }

  revalidatePath(`/trips/${tripId}`)
  return { success: true }
}

export async function createSettlementAction(params: {
  tripId: string
  toUser: string
  amount: number
  currency: Currency
  paidAt: string
  /** Payer; omitted = me. Only an offline member may be recorded as paying me. */
  fromUser?: string
}) {
  const { tripId, toUser, amount, currency, paidAt } = params

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: '請先登入' }
  const fromUser = params.fromUser ?? user.id

  const validationError = validateSettlementInput({ amount, currency, fromUser, toUser })
  if (validationError) return { error: validationError }

  const paidAtIso = normalizePaidAt(paidAt)
  if (!paidAtIso) return { error: '請選擇還款時間' }

  const { error } = await supabase.rpc('create_settlement', {
    p_trip_id: tripId,
    p_to_user: toUser,
    p_amount: amount,
    p_currency: currency,
    p_paid_at: paidAtIso,
    p_from_user: fromUser,
  })
  if (error) return { error: mapRpcError(error) }

  // Only an account receiver who isn't me has something to confirm.
  const [receiver] = pushRecipients([{ user_id: toUser }], user.id, await offlineIdsAmong(supabase, [toUser]))
  if (receiver) {
    const { data: me } = await supabase.from('profiles').select('display_name').eq('id', user.id).single()
    await sendPushToUsers([receiver], settlementRecordedPayload(me?.display_name ?? '成員', formatAmount(amount, currency)))
  }

  revalidatePath(`/trips/${tripId}`)
  revalidatePath(`/trips/${tripId}/balance`)
  return { success: true }
}

/**
 * Revalidate every surface that reflects a settlement's confirmation: the
 * review page, the trip and its balance, plus the layout for the badge count.
 */
function revalidateSettlementSurfaces(tripId: string) {
  revalidatePath('/review')
  revalidatePath('/', 'layout')
  revalidatePath(`/trips/${tripId}`)
  revalidatePath(`/trips/${tripId}/balance`)
}

/** Tells whoever recorded the settlement what the receiver decided. */
async function notifySettlementCreator(
  supabase: SupabaseClient,
  settlementId: string,
  payloadFor: typeof settlementConfirmedPayload,
) {
  const { data: { user } } = await supabase.auth.getUser()
  const { data: settlement } = await supabase
    .from('expenses')
    .select('amount, currency, trip_id, created_by')
    .eq('id', settlementId)
    .single()
  if (settlement && settlement.created_by !== user?.id) {
    await sendPushToUsers(
      [settlement.created_by],
      payloadFor(formatAmount(settlement.amount, settlement.currency), settlement.trip_id),
    )
  }
}

export async function confirmSettlementAction(settlementId: string, tripId: string) {
  const supabase = await createClient()
  const { data: confirmedId, error } = await supabase.rpc('approve_expense', { p_expense_id: settlementId })
  if (error) return { error: mapRpcError(error) }
  if (confirmedId) await notifySettlementCreator(supabase, settlementId, settlementConfirmedPayload)

  revalidateSettlementSurfaces(tripId)
  return { success: true }
}

export async function rejectSettlementAction(settlementId: string, tripId: string) {
  const supabase = await createClient()
  const { data: didReject, error } = await supabase.rpc('reject_expense', { p_expense_id: settlementId })
  if (error) return { error: mapRpcError(error) }
  if (didReject) await notifySettlementCreator(supabase, settlementId, settlementRejectedPayload)

  revalidateSettlementSurfaces(tripId)
  return { success: true }
}

export async function deleteExpenseAction(expenseId: string, tripId: string) {
  const supabase = await createClient()
  const { error } = await supabase.rpc('delete_expense', {
    p_expense_id: expenseId,
  })

  if (error) return { error: mapRpcError(error) }
  revalidatePath(`/trips/${tripId}`)
  return { success: true }
}
