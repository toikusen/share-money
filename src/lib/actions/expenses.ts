// src/lib/actions/expenses.ts
'use server'

import { loadHidden } from '@/lib/hidden'
import { nameSeen } from '@/lib/utils/hide'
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
import { isSelfRepayment } from '@/lib/utils/member-merge'
import { mapRpcError } from '@/lib/utils/rpc-error'
import { UNSURE, writeError } from '@/lib/utils/rpc-outcome'
import { OLD_PAGE } from '@/lib/utils/setting'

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
  return new Map(rows.map(({ user_id, profiles: p }) => [user_id, { name: p?.display_name ?? '成員', reachable: !!p && !p.offline_trip_id && !p.deleted_at, gone: !!p && (!!p.offline_trip_id || !!p.deleted_at) }]))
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

/** `changed`: nothing was written, because it is no longer what the page showed; `version` is what it is now. */
type Blocked = { error: string; changed: true; version?: number }
type ExpenseNow = NoticeRecord & { note: string | null; version: number }
type ExpenseContent = { title: string; amount: number; currency: Currency; paidBy: string; paidAt: string; note: string; splits: SplitInput[] }

const nowReads = (now: ExpenseNow) => `現在是「${now.title}」${formatAmount(now.amount, now.currency)}`

/** Named one by one in a message; more would not fit on a phone */
const NAMED_SHARES = 3

/**
 * Who paid and who shares it now, me first, then the shares that differ from
 * what was sent. Only the one who recorded an expense gets this far, but they may
 * have left the trip: then, or when the names cannot be read, this is empty.
 * Whoever has no name to be read is only counted.
 */
async function payerAndShares(supabase: SupabaseClient, now: ExpenseNow, sent: SplitInput[]): Promise<string> {
  const me = now.created_by
  const { data, error } = await supabase.from('trip_members').select('user_id, profiles(display_name)').eq('trip_id', now.trip_id)
  const members = (data ?? []) as unknown as { user_id: string; profiles: { display_name: string } | null }[]
  if (error) console.error('Failed to load who shares an expense', error)
  if (error || !members.some(m => m.user_id === me)) return ''

  const hidden = await loadHidden().catch(err => { console.error('Failed to load what is hidden', err) })
  if (!hidden) return ''
  const nameOf = (id: string) => {
    const name = members.find(m => m.user_id === id)?.profiles?.display_name
    return id === me ? '你' : name && nameSeen(hidden, id, name)
  }
  const differs = (s: SplitInput) => Number(sent.find(o => o.user_id === s.user_id)?.amount ?? 0) !== Number(s.amount)
  const shares = now.expense_splits.filter(s => s.amount > 0).sort((a, b) =>
    Number(b.user_id === me) - Number(a.user_id === me) || Number(differs(b)) - Number(differs(a)) || b.amount - a.amount)
  const named = shares.filter(s => nameOf(s.user_id)).slice(0, NAMED_SHARES)
  const others = shares.filter(s => !named.includes(s))
  const money = (amount: number) => formatAmount(amount, now.currency)
  const payer = nameOf(now.paid_by)
  return [
    payer && `，付款人是${payer}`,
    named.length > 0 && `，分擔是${[
      ...named.map(s => `${nameOf(s.user_id)} ${money(s.amount)}`),
      ...(others.length > 0 ? [`另外 ${others.length} 人共 ${money(others.reduce((sum, s) => sum + s.amount, 0))}`] : []),
    ].join('、')}`,
  ].filter(Boolean).join('')
}

/** What the expense says otherwise than what was sent, in words. */
function differences(now: ExpenseNow, sent: ExpenseContent): string[] {
  const shares = (splits: { user_id: string; amount: number }[]) =>
    JSON.stringify(splits.map(s => [s.user_id, Number(s.amount)]).sort(([a], [b]) => String(a).localeCompare(String(b))))
  // The form knows no seconds, so they are no difference anybody could see.
  const minute = (time: string) => Math.floor(new Date(time).getTime() / 60_000)
  return Object.entries({
    名稱: now.title !== sent.title,
    金額: Number(now.amount) !== sent.amount || now.currency !== sent.currency,
    付款人: now.paid_by !== sent.paidBy,
    付款時間: minute(now.paid_at) !== minute(sent.paidAt),
    分擔: shares(now.expense_splits) !== shares(sent.splits),
    備註: (now.note ?? '').trim() !== sent.note.trim(),
  }).filter(([, differs]) => differs).map(([field]) => field)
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
  /** One for each content that is sent, the same when that is sent again */
  requestId: string
  /** Of the expense when the form was opened */
  version: number
  /** What this form sent before, with other content */
  earlier: string[]
  expenseId: string
  tripId: string
  title: string
  amount: number
  currency: Currency
  paidBy: string
  paidAt: string
  note?: string
  splits: SplitInput[]
}): Promise<{ success: true } | Blocked | ReturnType<typeof writeError>> {
  const { expenseId, tripId, title, amount, currency, paidBy, paidAt, note, splits } = params
  if (!params.requestId || !Number.isInteger(params.version)) return { error: OLD_PAGE }

  const validationError = validateExpenseInput({ title, amount, splits })
  if (validationError) return { error: validationError }

  const paidAtIso = normalizePaidAt(paidAt)
  if (!paidAtIso) return { error: '請選擇付款時間' }

  const supabase = await createClient()
  const { data, error } = await supabase.rpc('save_expense', {
    p_request_id: params.requestId,
    p_version: params.version,
    p_earlier: params.earlier ?? [],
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

  const answer = data as { status?: unknown; was_saved?: boolean; current?: ExpenseNow; actor: string; before: NoticeRecord; after: NoticeRecord } | null
  const status = answer?.status
  if (status === 'gone') {
    return { changed: true, error: answer?.was_saved ? '你改的先前有存好，但這筆費用後來被刪除了。' : '這筆費用已經被刪除，這次改的沒有存。要留著的話，請關閉後重新記一筆。' }
  }
  if (status === 'conflict' && answer?.current) {
    const now = answer.current
    const other = differences(now, { title: title.trim(), amount, currency, paidBy, paidAt: paidAtIso, note: note ?? '', splits })
    if (other.length > 0) {
      const what = answer.was_saved ? '你先前送出的已經存好，之後這筆又被改過' : '這筆費用剛剛被改過（也可能是你先前送出的那次）'
      const who = await payerAndShares(supabase, now, splits)
      return {
        changed: true, version: now.version,
        error: `${what}，${nowReads(now)}${who ? `${who}。` : '，'}和你填的不一樣的有：${other.join('、')}。你填的還沒有存進去：要改用你填的，請再按一次「儲存變更」；要留著現在的，請按「取消」。`,
      }
    }
    // It already says what was sent, so there is nothing to save or to tell anybody.
  } else if (status !== 'saved' && status !== 'already_done') return { error: UNSURE, unsure: true }

  if (status === 'saved' && answer) inBackground(async startedAt => {
    const { actor, before, after } = answer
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

/** Tells whoever recorded the settlement that the receiver refused it; nobody when that is the payer too, after a merge. */
async function notifyRejected(supabase: SupabaseClient, settlementId: string, startedAt: number) {
  const { data: { user } } = await supabase.auth.getUser()
  const { data: settlement } = await supabase
    .from('expenses')
    .select('amount, currency, trip_id, created_by, paid_by')
    .eq('id', settlementId)
    .single()
  if (settlement && settlement.created_by !== user?.id && !isSelfRepayment(settlement.paid_by, user?.id)) {
    await sendPushToUsers(
      [settlement.created_by],
      settlementRejectedPayload(formatAmount(settlement.amount, settlement.currency), settlement.trip_id),
      startedAt,
    )
  }
}

type Answer = { status?: unknown; changed?: boolean } & Partial<Counted>

const NOT_WAITING = '這筆還款已經不在了，可能被刪除了，這次沒有變更。'
const ALREADY_CONFIRMED = '這筆還款已經確認收款，沒有改成拒絕。如果其實沒收到，請和對方說好，再記一筆由你付款、對方全部分擔的費用補回來。'
const ALREADY_REJECTED = '這筆還款已經被拒絕，沒有改成確認。如果真的有收到，請對方刪除那一筆，再重新記錄。'

/** What a settlement turned out to be when it is not what was asked for; null when it is. */
function otherAnswer(status: unknown, wanted: 'approved' | 'rejected'): Blocked | { error: string; unsure: true } | null {
  switch (status) {
    case wanted: return null
    case 'approved': return { error: ALREADY_CONFIRMED, changed: true }
    case 'rejected': return { error: ALREADY_REJECTED, changed: true }
    case 'gone': return { error: NOT_WAITING, changed: true }
    default: return { error: UNSURE, unsure: true }
  }
}

export async function confirmSettlementAction(settlementId: string, tripId: string) {
  const supabase = await createClient()
  const { data, error } = await supabase.rpc('answer_settlement', { p_expense_id: settlementId, p_accept: true })
  if (error) return writeError(error, mapRpcError(error))
  const answer = data as Answer | null
  const other = otherAnswer(answer?.status, 'approved')
  if (other) return other

  // No ledger = confirmed before: everyone was told then.
  if (answer?.changed && answer.ledger) inBackground(async startedAt => {
    const counted = answer as Counted
    const { actor, record } = counted
    // To oneself (after a merge) it moved no money and kept no ledger open
    if (isSelfRepayment(record.paid_by, record.expense_splits[0]?.user_id)) return
    const confirmed = settlementConfirmedPayload(formatAmount(record.amount, record.currency), record.trip_id)
    await sendNotices(await settledNotices(supabase, counted)
      ?? (record.created_by === actor ? [] : [{ to: record.created_by, payload: confirmed }]), startedAt)
  })

  revalidateSettlementSurfaces(tripId)
  return { success: true }
}

export async function rejectSettlementAction(settlementId: string, tripId: string) {
  const supabase = await createClient()
  const { data, error } = await supabase.rpc('answer_settlement', { p_expense_id: settlementId, p_accept: false })
  if (error) return writeError(error, mapRpcError(error))
  const answer = data as Answer | null
  const other = otherAnswer(answer?.status, 'rejected')
  if (other) return other
  if (answer?.changed) inBackground(startedAt => notifyRejected(supabase, settlementId, startedAt))

  revalidateSettlementSurfaces(tripId)
  return { success: true }
}

/** `version`: of the expense on the screen, so that an old request does not delete what was changed since. */
export async function deleteExpenseAction(expenseId: string, tripId: string, version: number): Promise<{ success: true } | Blocked | ReturnType<typeof writeError>> {
  if (!Number.isInteger(version)) return { error: OLD_PAGE }
  const supabase = await createClient()
  const { data, error } = await supabase.rpc('drop_expense', { p_expense_id: expenseId, p_version: version })

  if (error) return writeError(error, mapRpcError(error))

  const answer = data as { status?: unknown; current?: ExpenseNow; actor: string; before: NoticeRecord } | null
  if (answer?.status === 'conflict' && answer.current) {
    return {
      changed: true, version: answer.current.version,
      error: `這筆剛剛被改過（也可能是你先前送出的那次），${nowReads(answer.current)}，所以沒有刪除。還是要刪除的話，請再按一次。`,
    }
  }
  if (answer?.status !== 'deleted' && answer?.status !== 'gone') return { error: UNSURE, unsure: true }

  // Gone already: everyone was told then.
  if (answer.status === 'deleted') inBackground(async startedAt => {
    const { actor, before } = answer
    await sendNotices(recordDeletedNotices(actor, before, await loadMembers(supabase, before.trip_id, actor)), startedAt)
  })

  revalidatePath(`/trips/${tripId}`)
  return { success: true }
}
