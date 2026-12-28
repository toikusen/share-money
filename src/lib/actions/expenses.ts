// src/lib/actions/expenses.ts
'use server'

import { getCaller } from '@/lib/supabase/caller'
import { accessError, type AccessError } from '@/lib/utils/access'
import { createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { validateExpenseInput, validateSettlementInput } from '@/lib/utils/expenses'
import type { SplitInput, Currency } from '@/types/database'
import { sendPushToUsers } from '@/lib/push'
import { pushRecipients, expenseAddedPayload, settlementConfirmedPayload, settlementRejectedPayload, settlementRecordedPayload } from '@/lib/notify'
import { formatAmount } from '@/lib/utils/currency'
import { mapRpcError } from '@/lib/utils/rpc-error'
import { UNSURE, writeError } from '@/lib/utils/rpc-outcome'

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

/** Who filled the form in, and the number that stays the same however often it is sent. */
type Submission = { requestId: string; userId: string }

const OTHER_ACCOUNT = '登入的帳號換了，這次沒有送出。請重新整理。'

const CHANGED_EXPENSE = '前一次送出的已經記到了，這次改的沒有存。請關閉後，從清單修改那一筆。'
const CHANGED_SETTLEMENT = '前一次送出的已經記到了，這次改的沒有存。要改的話，請關閉後刪除那一筆，再重新記錄。'

/** What create_*_once said. Anything but the three known answers proves nothing. */
function recordedAs(status: unknown, changedText: string): { created: boolean } | { error: string; unsure?: true; changed?: true } {
  if (status === 'created' || status === 'already_done') return { created: status === 'created' }
  if (status === 'changed') return { error: changedText, changed: true }
  return { error: UNSURE, unsure: true }
}

/** Whether my form with this number was recorded; changes nothing. */
export async function wasRecordedAction(requestId: string): Promise<{ recorded: boolean } | { error: string } | AccessError> {
  const supabase = await createClient()
  const { data, error } = await supabase.rpc('write_request_recorded', { p_request_id: requestId })
  const access = error && accessError(error)
  if (access) return access
  return error || typeof data !== 'boolean' ? { error: '現在連不上，請稍後再試。' } : { recorded: data }
}

export async function createExpenseAction(params: Submission & {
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
  const { user, error: refused } = await getCaller(supabase)
  if (!user) return { error: refused }
  if (user.id !== params.userId) return { error: OTHER_ACCOUNT }
  const { data: status, error } = await supabase.rpc('create_expense_once', {
    p_request_id: params.requestId,
    p_trip_id: tripId,
    p_title: title.trim(),
    p_amount: amount,
    p_currency: currency,
    p_paid_by: paidBy,
    p_paid_at: paidAtIso,
    p_splits: splits,
    p_note: note ?? null,
  })

  if (error) return writeError(error, mapRpcError(error))

  const recorded = recordedAs(status, CHANGED_EXPENSE)
  if ('error' in recorded) return recorded

  // Sent again: everyone was told the first time.
  if (recorded.created) {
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

  if (error) return writeError(error, mapRpcError(error))

  revalidatePath(`/trips/${tripId}`)
  return { success: true }
}

export async function createSettlementAction(params: Submission & {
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
  const { user, error: refused } = await getCaller(supabase)
  if (!user) return { error: refused }
  if (user.id !== params.userId) return { error: OTHER_ACCOUNT }
  const fromUser = params.fromUser ?? user.id

  const validationError = validateSettlementInput({ amount, currency, fromUser, toUser })
  if (validationError) return { error: validationError }

  const paidAtIso = normalizePaidAt(paidAt)
  if (!paidAtIso) return { error: '請選擇還款時間' }

  const { data: status, error } = await supabase.rpc('create_settlement_once', {
    p_request_id: params.requestId,
    p_trip_id: tripId,
    p_to_user: toUser,
    p_amount: amount,
    p_currency: currency,
    p_paid_at: paidAtIso,
    p_from_user: fromUser,
  })
  if (error) return writeError(error, mapRpcError(error))

  const recorded = recordedAs(status, CHANGED_SETTLEMENT)
  if ('error' in recorded) return recorded

  // Only an account receiver who isn't me has something to confirm.
  const [receiver] = !recorded.created ? [] : pushRecipients([{ user_id: toUser }], user.id, await offlineIdsAmong(supabase, [toUser]))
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
  if (error) return writeError(error, mapRpcError(error))
  if (confirmedId) await notifySettlementCreator(supabase, settlementId, settlementConfirmedPayload)

  revalidateSettlementSurfaces(tripId)
  return { success: true }
}

export async function rejectSettlementAction(settlementId: string, tripId: string) {
  const supabase = await createClient()
  const { data: didReject, error } = await supabase.rpc('reject_expense', { p_expense_id: settlementId })
  if (error) return writeError(error, mapRpcError(error))
  if (didReject) await notifySettlementCreator(supabase, settlementId, settlementRejectedPayload)

  revalidateSettlementSurfaces(tripId)
  return { success: true }
}

export async function deleteExpenseAction(expenseId: string, tripId: string) {
  const supabase = await createClient()
  const { error } = await supabase.rpc('delete_expense', {
    p_expense_id: expenseId,
  })

  if (error) return writeError(error, mapRpcError(error))
  revalidatePath(`/trips/${tripId}`)
  return { success: true }
}
