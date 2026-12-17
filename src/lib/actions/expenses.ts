// src/lib/actions/expenses.ts
'use server'

import { createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { validateExpenseInput, validateSettlementInput } from '@/lib/utils/expenses'
import type { SplitInput, Currency } from '@/types/database'
import { sendPushToUsers } from '@/lib/push'
import { pendingRecipients, approvalNeededPayload, rejectedPayload, approvedPayload, settlementRecordedPayload } from '@/lib/notify'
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
    const candidates = pendingRecipients(splits, user.id)
    const recipients = pendingRecipients(splits, user.id, await offlineIdsAmong(supabase, candidates))
    await sendPushToUsers(recipients, approvalNeededPayload(title.trim()))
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
  const [receiver] = pendingRecipients([{ user_id: toUser }], user.id, await offlineIdsAmong(supabase, [toUser]))
  if (receiver) {
    const { data: me } = await supabase.from('profiles').select('display_name').eq('id', user.id).single()
    await sendPushToUsers([receiver], settlementRecordedPayload(me?.display_name ?? '成員', formatAmount(amount, currency)))
  }

  revalidatePath(`/trips/${tripId}`)
  revalidatePath(`/trips/${tripId}/balance`)
  return { success: true }
}

/**
 * Revalidate every surface that reflects approval state: the review page,
 * the trip and its balance, plus the layout for the nav badge count.
 */
function revalidateApprovalSurfaces(tripId?: string) {
  revalidatePath('/review')
  revalidatePath('/', 'layout')
  if (tripId) {
    revalidatePath(`/trips/${tripId}`)
    revalidatePath(`/trips/${tripId}/balance`)
  }
}

export async function approveExpenseAction(expenseId: string, tripId?: string) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  const { data: fullyApprovedId, error } = await supabase.rpc('approve_expense', { p_expense_id: expenseId })
  if (error) return { error: mapRpcError(error) }

  if (fullyApprovedId) {
    const { data: exp } = await supabase
      .from('expenses')
      .select('title, trip_id, created_by')
      .eq('id', fullyApprovedId)
      .single()
    if (exp && exp.created_by !== user?.id) {
      await sendPushToUsers([exp.created_by], approvedPayload(exp.title, exp.trip_id))
    }
  }

  revalidateApprovalSurfaces(tripId)
  return { success: true }
}

export async function rejectExpenseAction(expenseId: string, tripId?: string) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  const { data: didReject, error } = await supabase.rpc('reject_expense', { p_expense_id: expenseId })
  if (error) return { error: mapRpcError(error) }

  if (didReject) {
    const { data: exp } = await supabase
      .from('expenses')
      .select('title, trip_id, created_by')
      .eq('id', expenseId)
      .single()
    if (exp && exp.created_by !== user?.id) {
      await sendPushToUsers([exp.created_by], rejectedPayload(exp.title, exp.trip_id))
    }
  }

  revalidateApprovalSurfaces(tripId)
  return { success: true }
}

export async function approveAllPendingAction() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  const { data: ids, error } = await supabase.rpc('approve_all_pending')
  if (error) return { error: mapRpcError(error) }

  // PostgREST can return SETOF uuid as string[] OR as { approve_all_pending: string }[]
  // depending on version. Normalize defensively to string[] before use.
  const rawIds = (ids ?? []) as unknown[]
  const approvedIds = rawIds
    .map(r =>
      typeof r === 'string' ? r : ((r as Record<string, unknown>).approve_all_pending ?? (r as Record<string, unknown>).expense_id ?? Object.values(r as Record<string, unknown>)[0]) as string
    )
    .filter(Boolean)

  if (approvedIds.length > 0) {
    const { data: exps } = await supabase
      .from('expenses')
      .select('title, trip_id, created_by')
      .in('id', approvedIds)
    await Promise.all(
      (exps ?? []).map(exp =>
        exp.created_by !== user?.id
          ? sendPushToUsers([exp.created_by], approvedPayload(exp.title, exp.trip_id))
          : Promise.resolve()
      )
    )
  }

  revalidateApprovalSurfaces()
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
