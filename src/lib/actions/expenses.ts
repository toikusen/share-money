// src/lib/actions/expenses.ts
'use server'

import { getCaller } from '@/lib/supabase/caller'
import { accessError, type AccessError } from '@/lib/utils/access'
import { createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { validateExpenseInput, validateSettlementInput } from '@/lib/utils/expenses'
import type { SplitInput, Currency } from '@/types/database'
import { inBackground } from '@/lib/background'
import { sendNotices, sendPushToUsers } from '@/lib/push'
import {
  allSettledNotices, expenseAddedPayload, expenseChangedNotices, pushRecipients, recordDeletedNotices, settlementConfirmedPayload,
  settlementRecordedPayload, settlementRejectedPayload, type Notice, type NoticeLedger, type NoticeMembers, type NoticeRecord,
} from '@/lib/notify'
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

/**
 * Who is in the trip now. Throws when that cannot be read. Somebody who has just
 * been removed gets an empty list and no error, so `actorId`, on whose behalf it
 * is read, has to be in it.
 */
async function loadMembers(supabase: SupabaseClient, tripId: string, actorId: string): Promise<NoticeMembers> {
  const { data, error } = await supabase
    .from('trip_members')
    .select('user_id, profiles(display_name, offline_trip_id, deleted_at)')
    .eq('trip_id', tripId)
  if (error) throw new Error('Failed to load whom to notify', { cause: error })
  const rows = data as unknown as { user_id: string; profiles: { display_name: string; offline_trip_id: string | null; deleted_at: string | null } | null }[]
  if (!rows.some(r => r.user_id === actorId)) throw new Error('No longer in the trip: cannot tell whom to notify')
  return new Map(rows.map(({ user_id, profiles: p }) => [user_id, { name: p?.display_name ?? '成員', reachable: !!p && !p.offline_trip_id && !p.deleted_at }]))
}

/** A repayment that counts from now on, with the ledger as it left it (0034). */
type Counted = { actor: string; record: NoticeRecord; ledger: NoticeLedger }

/** Null when something is still open, and when that cannot be told. */
async function settledNotices(supabase: SupabaseClient, { actor, record, ledger }: Counted): Promise<Notice[] | null> {
  try {
    return allSettledNotices(actor, record, ledger, await loadMembers(supabase, record.trip_id, actor))
  } catch (err) {
    console.error('Failed to tell whether a trip is settled', err)
    return null
  }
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
  if (recorded.created) inBackground(async startedAt => {
    const candidates = pushRecipients(splits, user.id)
    const recipients = pushRecipients(splits, user.id, await offlineIdsAmong(supabase, candidates))
    await sendPushToUsers(recipients, expenseAddedPayload(title.trim(), tripId), startedAt)
  })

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
  const { data, error } = await supabase.rpc('change_expense', {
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

  inBackground(async startedAt => {
    const { actor, before, after } = data as { actor: string; before: NoticeRecord; after: NoticeRecord }
    await sendNotices(expenseChangedNotices(actor, before, after, await loadMembers(supabase, after.trip_id, actor)), startedAt)
  })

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

  const { data, error } = await supabase.rpc('record_settlement', {
    p_request_id: params.requestId,
    p_trip_id: tripId,
    p_to_user: toUser,
    p_amount: amount,
    p_currency: currency,
    p_paid_at: paidAtIso,
    p_from_user: fromUser,
  })
  if (error) return writeError(error, mapRpcError(error))

  const answer = data as { status: unknown } & Partial<Counted> | null
  const recorded = recordedAs(answer?.status, CHANGED_SETTLEMENT)
  if ('error' in recorded) return recorded

  if (recorded.created) inBackground(async startedAt => {
    // With a 臨時成員 it counts at once, and may be the last one.
    if (answer?.ledger) return sendNotices(await settledNotices(supabase, answer as Counted) ?? [], startedAt)
    // Only an account receiver who isn't me has something to confirm.
    const [receiver] = pushRecipients([{ user_id: toUser }], user.id, await offlineIdsAmong(supabase, [toUser]))
    if (!receiver) return
    const { data: me } = await supabase.from('profiles').select('display_name').eq('id', user.id).single()
    await sendPushToUsers([receiver], settlementRecordedPayload(me?.display_name ?? '成員', formatAmount(amount, currency)), startedAt)
  })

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

/** Tells whoever recorded the settlement that the receiver refused it. */
async function notifyRejected(supabase: SupabaseClient, settlementId: string, startedAt: number) {
  const { data: { user } } = await supabase.auth.getUser()
  const { data: settlement } = await supabase
    .from('expenses')
    .select('amount, currency, trip_id, created_by')
    .eq('id', settlementId)
    .single()
  if (settlement && settlement.created_by !== user?.id) {
    await sendPushToUsers(
      [settlement.created_by],
      settlementRejectedPayload(formatAmount(settlement.amount, settlement.currency), settlement.trip_id),
      startedAt,
    )
  }
}

export async function confirmSettlementAction(settlementId: string, tripId: string) {
  const supabase = await createClient()
  const { data, error } = await supabase.rpc('confirm_settlement', { p_expense_id: settlementId })
  if (error) return writeError(error, mapRpcError(error))

  // Empty = confirmed before: everyone was told then.
  const counted = data as Counted | null
  if (counted) inBackground(async startedAt => {
    const { actor, record } = counted
    const confirmed = settlementConfirmedPayload(formatAmount(record.amount, record.currency), record.trip_id)
    await sendNotices(await settledNotices(supabase, counted)
      ?? (record.created_by === actor ? [] : [{ to: record.created_by, payload: confirmed }]), startedAt)
  })

  revalidateSettlementSurfaces(tripId)
  return { success: true }
}

export async function rejectSettlementAction(settlementId: string, tripId: string) {
  const supabase = await createClient()
  const { data: didReject, error } = await supabase.rpc('reject_expense', { p_expense_id: settlementId })
  if (error) return writeError(error, mapRpcError(error))
  if (didReject) inBackground(startedAt => notifyRejected(supabase, settlementId, startedAt))

  revalidateSettlementSurfaces(tripId)
  return { success: true }
}

export async function deleteExpenseAction(expenseId: string, tripId: string) {
  const supabase = await createClient()
  const { data, error } = await supabase.rpc('remove_expense', {
    p_expense_id: expenseId,
  })

  if (error) return writeError(error, mapRpcError(error))

  // Empty = it was gone already: everyone was told then.
  const removed = data as { actor: string; before: NoticeRecord } | null
  if (removed) inBackground(async startedAt => {
    const { actor, before } = removed
    await sendNotices(recordDeletedNotices(actor, before, await loadMembers(supabase, before.trip_id, actor)), startedAt)
  })

  revalidatePath(`/trips/${tripId}`)
  return { success: true }
}
