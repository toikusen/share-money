// src/lib/actions/members.ts
'use server'

import { getCaller } from '@/lib/supabase/caller'
import { createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { claimErrorMessage, offlineMemberErrorMessage } from '@/lib/utils/offline-member'
import { getRequestSiteUrl } from '@/lib/site-url'
import { loadHidden } from '@/lib/hidden'
import { readLedger } from '@/lib/ledger'
import { HIDDEN_NAME, HIDDEN_TITLE, hidesAnything, isStandIn, nameSeen, type Hidden } from '@/lib/utils/hide'
import { inBackground } from '@/lib/background'
import { sendPushToUsers } from '@/lib/push'
import { memberBoundPayload, memberUndonePayload, pushRecipients, type NotificationPayload } from '@/lib/notify'
import { UNSURE, writeError } from '@/lib/utils/rpc-outcome'
import { joinErrorMessage } from '@/lib/utils/join'
import { howToGoOn, isStamp, OLD_PAGE, settingReply, stampParams, type SettingReply, type Stamp } from '@/lib/utils/setting'
import { mergeError, type MergeChoices, type MergeError, type MergePreview, type MergeReviewData, type UndoResult } from '@/lib/utils/member-merge'
import { isRate } from '@/lib/utils/currency'
import { needsRate } from '@/lib/utils/daily-spend'
import { mergeAmounts } from '@/lib/utils/merge-amounts'
import type { LedgerRecord } from '@/lib/utils/settlement-view'

type SupabaseClient = Awaited<ReturnType<typeof createClient>>

/**
 * Tells everyone in the trip but `actorId` what happened to the member
 * `userId`. Best effort: the change is already committed (and in the activity
 * log), so nothing here may throw.
 */
async function notifyMembers(
  startedAt: number, supabase: SupabaseClient, tripId: string, actorId: string, userId: string, payloadFor: (userName: string) => NotificationPayload,
) {
  try {
    const { data } = await supabase
      .from('trip_members')
      .select('user_id, profiles(display_name, offline_trip_id)')
      .eq('trip_id', tripId)
    const members = (data ?? []) as unknown as { user_id: string; profiles: { display_name: string; offline_trip_id: string | null } | null }[]
    const name = members.find(m => m.user_id === userId)?.profiles?.display_name ?? '成員'
    const offlineIds = members.filter(m => m.profiles?.offline_trip_id).map(m => m.user_id)
    await sendPushToUsers(
      pushRecipients(members, actorId, offlineIds),
      payloadFor(name),
      startedAt,
    )
  } catch (err) {
    console.error('Failed to notify members of a member change', err)
  }
}

/** Not in the ledger. `code`: what the database said, or SIGNED_OUT, NO_ANSWER or UNKNOWN. */
type NotIn = { code: string; error: string; unsure?: true }

/** Joins, as a new member or taking over the offline member `offlineId`. Going to the ledger is up to whoever asked. */
export async function joinLedgerAction(inviteToken: string, offlineId: string | null): Promise<{ tripId: string } | NotIn> {
  const supabase = await createClient()
  const caller = await getCaller(supabase)
  if (!caller.user) return { code: caller.signedOut ? 'SIGNED_OUT' : 'NO_ANSWER', error: caller.error }

  const { data, error } = offlineId === null
    ? await supabase.rpc('join_trip', { p_invite_token: inviteToken })
    : await supabase.rpc('join_trip_as', { p_invite_token: inviteToken, p_offline_id: offlineId })
  const row = offlineId === null ? null : (data as { trip_id: string; offline_name: string; already_done: boolean }[] | null)?.[0]
  const tripId = offlineId === null ? data as string | null : row?.trip_id
  if (error || !tripId) {
    const code = error?.message.match(/^[A-Z_]{6,}$/)?.[0] ?? 'UNKNOWN'
    if (code === 'UNKNOWN') console.error('Failed to join a ledger', error)
    return { ...(error ? writeError(error, joinErrorMessage(code)) : { error: UNSURE, unsure: true }), code }
  }

  const me = caller.user.id
  // already_done = double click or retry: everyone was told the first time.
  if (row && !row.already_done) inBackground(startedAt => notifyMembers(startedAt, supabase, tripId, me, me, name => memberBoundPayload(name, row.offline_name, false, tripId)))

  revalidatePath('/trips')
  revalidatePath(`/trips/${tripId}`)
  return { tripId }
}

export async function joinTripAction(inviteToken: string) {
  const joined = await joinLedgerAction(inviteToken, null)
  if ('tripId' in joined) redirect(`/trips/${joined.tripId}`)
  if (joined.code === 'SIGNED_OUT') redirect(`/login?next=${encodeURIComponent(`/join/${inviteToken}`)}`)
  if (joined.code === 'INVALID_TOKEN') redirect('/join/invalid')
  return { error: joined.error }
}

/** Joins and takes over one offline member (「你是裡面的哪一位？」), all or nothing. */
export async function joinTripAsAction(inviteToken: string, offlineId: string) {
  const joinPath = `/join/${encodeURIComponent(inviteToken)}`
  const joined = await joinLedgerAction(inviteToken, offlineId)
  if ('tripId' in joined) redirect(`/trips/${joined.tripId}`)
  if (joined.code === 'SIGNED_OUT') redirect(`/login?next=${encodeURIComponent(joinPath)}`)
  if (joined.code === 'INVALID_TOKEN') redirect('/join/invalid')
  redirect(`${joinPath}?error=${['NO_ANSWER', 'UNKNOWN'].includes(joined.code) ? 'JOIN_FAILED' : joined.code}`)
}

export async function addOfflineMemberAction(tripId: string, name: string) {
  const supabase = await createClient()
  const { error } = await supabase.rpc('add_offline_member', { p_trip_id: tripId, p_name: name })
  if (error) return writeError(error, offlineMemberErrorMessage(error.message, name.trim()))
  revalidatePath(`/trips/${tripId}`)
  return { success: true }
}

/** The name of an offline member as an answer may say it. What is hidden cannot be read: not at all. */
async function nameShown(id: string): Promise<(name: string) => string> {
  const hidden = await loadHidden().catch(err => { console.error('Failed to load what is hidden', err) })
  return name => (hidden ? nameSeen(hidden, id, name) : HIDDEN_NAME)
}

export async function renameOfflineMemberAction(stamp: Stamp, tripId: string, offlineId: string, name: string): Promise<SettingReply | ReturnType<typeof writeError>> {
  if (!isStamp(stamp)) return { error: OLD_PAGE }
  if (isStandIn(name)) return { error: '這是收起名字後的代稱，不是原本的名字。沒有儲存，請填真正的名字。' }
  const supabase = await createClient()
  const shown = await nameShown(offlineId)
  const { data, error } = await supabase.rpc('save_profile_name', { ...stampParams(stamp), p_user_id: offlineId, p_name: name })
  if (error) return writeError(error, offlineMemberErrorMessage(error.message, name.trim()))
  revalidatePath(`/trips/${tripId}`)
  return settingReply<{ name: string }>(data, '名字', ({ current }) => `現在是「${shown(current.name)}」。${howToGoOn('儲存名字', '請按「取消」')}`)
}

export async function removeOfflineMemberAction(tripId: string, offlineId: string, name: string) {
  const supabase = await createClient()
  const { error } = await supabase.rpc('remove_offline_member', { p_offline_id: offlineId })
  if (error) return writeError(error, offlineMemberErrorMessage(error.message, name))
  revalidatePath(`/trips/${tripId}`)
  return { success: true }
}

/** Trip creator or a manager (RPC enforces). Re-issuing invalidates the previous link. */
export async function createMemberClaimAction(offlineId: string) {
  const supabase = await createClient()
  const { data, error } = await supabase.rpc('create_member_claim', { p_offline_id: offlineId })
  if (error) return writeError(error, claimErrorMessage(error.message))
  return { url: `${await getRequestSiteUrl()}/claim/${data}` }
}

/** The clocks of the website and the database may differ by this much. */
const CLOCKS_APART_MS = 60_000

/** From when on a claim can be the one that got no answer; null = not a time that loadAppClaim gave out. */
function claimedFrom(since: unknown): string | null {
  const time = typeof since === 'string' ? Date.parse(since) : NaN
  return !Number.isNaN(time) && new Date(time).toISOString() === since ? new Date(time - CLOCKS_APART_MS).toISOString() : null
}

/**
 * Binds the offline member behind `token` to the signed-in account; refused for someone already in the trip.
 *
 * The link works once. `before`: what it showed, and when, when it was sent
 * without an answer; if the caller has taken over that member since, that is the
 * answer. Without a time it is not looked for: it could be another ledger of the
 * same name from long ago.
 */
export async function claimMemberAction(token: string, before: { trip: string; member: string; since: string } | null): Promise<{ tripId: string } | NotIn> {
  const supabase = await createClient()
  const caller = await getCaller(supabase)
  if (!caller.user) return { code: caller.signedOut ? 'SIGNED_OUT' : 'NO_ANSWER', error: caller.error }
  const me = caller.user.id

  const { data, error } = await supabase.rpc('claim_offline_member', { p_token: token })
  const row = (data as { trip_id: string; offline_name: string; merged: boolean }[] | null)?.[0]
  if (error || !row) {
    const code = error?.message.match(/[A-Z_]{6,}/)?.[0] ?? 'UNKNOWN'
    const from = claimedFrom(before?.since)
    if (code === 'INVALID_CLAIM' && before && from) {
      // Row security: only ledgers the caller is in
      const { data: done, error: unknown } = await supabase.from('activity_logs').select('trip_id, trips!inner(name)')
        .eq('action', 'member.bound').eq('actor_id', me).eq('details->>offline_name', before.member).eq('trips.name', before.trip).gte('created_at', from)
        .order('created_at', { ascending: false }).limit(1)
      if (unknown) return { code: 'UNKNOWN', error: UNSURE, unsure: true }
      if (done[0]) return { tripId: done[0].trip_id as string }
    }
    return { ...(error ? writeError(error, code === 'UNKNOWN' ? '剛剛沒有接手成功，請再試一次。' : claimErrorMessage(code)) : { error: UNSURE, unsure: true }), code }
  }

  inBackground(startedAt => notifyMembers(startedAt, supabase, row.trip_id, me, me, name => memberBoundPayload(name, row.offline_name, row.merged, row.trip_id)))

  revalidatePath('/trips')
  revalidatePath(`/trips/${row.trip_id}`)
  return { tripId: row.trip_id }
}

export async function claimOfflineMemberAction(token: string) {
  const claimed = await claimMemberAction(token, null)
  if ('tripId' in claimed) redirect(`/trips/${claimed.tripId}`)
  if (claimed.code === 'SIGNED_OUT') redirect(`/login?next=${encodeURIComponent(`/claim/${token}`)}`)
  redirect(`/claim/${encodeURIComponent(token)}?error=${claimed.code}`)
}

const LEDGER = {
  trip: 'id, exchange_rate',
  members: 'user_id',
  expenses: 'id, title, created_by, amount, currency, paid_by, paid_at, created_at, kind, expense_splits(expense_id, user_id, amount, approval_status)',
}

/** How often to start over when somebody changes the ledger while it is being read */
const MAX_READS = 3

/**
 * Trip creator or a manager (RPC enforces). Changes nothing; `picked` may name only some of the expenses.
 *
 * The version is that of the ledger the amounts were worked out from: it was the
 * same before and after reading it. Otherwise a merge could be confirmed from
 * amounts that never were.
 */
export async function previewMemberMergeAction(
  tripId: string, offlineId: string, userId: string, picked: MergeChoices,
): Promise<{ preview: MergeReviewData } | MergeError> {
  const supabase = await createClient()
  const ask = async () => {
    const { data, error } = await supabase.rpc('preview_member_merge', {
      p_trip_id: tripId, p_offline_id: offlineId, p_user_id: userId, p_choices: picked,
    })
    return error || !data ? { refused: reportMergeError('Failed to preview a member merge', error, false) } : { preview: data as MergePreview }
  }
  try {
    let before = await ask()
    for (let read = 0; read < MAX_READS; read++) {
      if (before.refused) return before.refused
      const { preview } = before
      const ledger = await readLedger<{ exchange_rate: number | null }, { user_id: string }, LedgerRecord>(supabase, tripId, LEDGER)
      if (!ledger) return mergeError({ message: 'NOT_MEMBER' }, false)
      const after = await ask()
      if (after.preview?.version === preview.version) {
        const exchangeRate = ledger.trip.exchange_rate
        const amounts = mergeAmounts({ records: ledger.expenses, memberIds: ledger.members.map(m => m.user_id), exchangeRate, offlineId, userId, preview })
        // The titles of the ledger: in those, what the caller does not want to see is replaced already
        const titles = new Map(ledger.expenses.map(e => [e.id, e.title]))
        const expenses = preview.expenses.map(e => ({ ...e, title: titles.get(e.expense_id) ?? HIDDEN_TITLE }))
        return { preview: { ...preview, expenses, amounts, exchangeRate } }
      }
      before = after
    }
    return mergeError({ message: 'TRY_AGAIN' }, false)
  } catch (error) {
    console.error('Failed to work out the amounts after a member merge', { tripId, error })
    return mergeError(null, false)
  }
}

/** Why a merge confirmed at `seen` (undefined = not sent) must not happen; null = as far as the rate goes, it may. */
async function refusedForRate(supabase: SupabaseClient, tripId: string, seen: number | null | undefined): Promise<MergeError | null> {
  try {
    // Without a row the caller is not in the trip, which the merge itself says better
    if (isRate(seen ?? null)) {
      const { data: trip, error } = await supabase.from('trips').select('exchange_rate').eq('id', tripId).maybeSingle()
      if (error) throw error
      return trip && trip.exchange_rate !== seen ? mergeError({ message: 'PREVIEW_OUTDATED' }, false) : null
    }
    const ledger = await readLedger<{ exchange_rate: number | null }, { user_id: string }, LedgerRecord>(supabase, tripId, LEDGER)
    if (!ledger) return null
    const { trip: { exchange_rate: rate }, expenses } = ledger
    if (seen === undefined) return needsRate(expenses, null) ? mergeError({ message: 'OLD_PAGE' }, false) : null
    if (isRate(rate)) return mergeError({ message: 'PREVIEW_OUTDATED' }, false)
    return needsRate(expenses, rate) ? mergeError({ message: 'RATE_MISSING' }, false) : null
  } catch (error) {
    // An earlier try may have got through, so this does not say that nothing happened
    return reportMergeError('Failed to read the rate before a member merge', error as { message: string; code?: string }, true)
  }
}

/**
 * Trip creator or a manager (RPC enforces). `version`, `choices` and `exchangeRate`
 * come unchanged from the preview on screen. The version does not cover the rate,
 * which moves the amounts as well, so that is compared here (null = none is a
 * value like any other). With foreign money in the ledger nothing is merged by a
 * page from before it was sent, which has to be loaded again, or without a rate,
 * because a merge cannot simply be taken back and nobody knows the amounts.
 */
export async function mergeOfflineMemberAction(
  tripId: string, offlineId: string, userId: string, version: string, choices: MergeChoices, exchangeRate?: number | null,
): Promise<{ offlineName: string } | MergeError> {
  const supabase = await createClient()
  const refused = await refusedForRate(supabase, tripId, exchangeRate)
  if (refused) return refused
  const { data, error } = await supabase.rpc('merge_offline_member', {
    p_trip_id: tripId, p_offline_id: offlineId, p_user_id: userId, p_version: version, p_choices: choices,
  })
  const result = data as { offline_name: string; already_done: boolean } | null
  if (error || !result) return reportMergeError('Failed to merge an offline member', error, true)

  // already_done = double click or retry: everyone was told the first time.
  if (!result.already_done) inBackground(startedAt => notifyByCaller(startedAt, supabase, tripId, userId, name => memberBoundPayload(name, result.offline_name, true, tripId)))
  revalidateLedger(tripId)
  return { offlineName: (await nameShown(offlineId))(result.offline_name) }
}

/**
 * Trip creator or a manager (RPC enforces). Undoes a merge (the account stays), or
 * releases a member bound on joining (the account leaves the trip).
 */
export async function unbindMemberAction(tripId: string, userId: string): Promise<{ result: UndoResult } | MergeError> {
  const supabase = await createClient()
  let hidden: Hidden
  try { hidden = await loadHidden() } catch (error) {
    return reportMergeError('Failed to load what is hidden', error as { message: string; code?: string }, false)
  }
  const { data, error } = await supabase.rpc('unbind_member', { p_trip_id: tripId, p_user_id: userId })
  const result = data as UndoResult | null
  // It carries the old name of an offline member, and not who took that one over
  if (error?.message.startsWith('UNDO_LATER_MERGE_FIRST:') && hidesAnything(hidden)) return mergeError({ message: `UNDO_LATER_MERGE_FIRST:${HIDDEN_NAME}` }, true)
  if (error || !result) return reportMergeError('Failed to unbind a member', error, true)

  if (result.merged) inBackground(startedAt => notifyByCaller(startedAt, supabase, tripId, userId, name => memberUndonePayload(name, tripId)))
  revalidateLedger(tripId)
  return { result: result.merged ? { ...result, changed: await titlesSeen(supabase, hidden, result.changed) } : result }
}

/** Titles of expenses in an answer. It is done by now, so those that cannot be looked up are replaced and nothing fails. */
async function titlesSeen<E extends { expense_id: string; title: string }>(supabase: SupabaseClient, hidden: Hidden, changed: E[]): Promise<E[]> {
  if (changed.length === 0 || !hidesAnything(hidden)) return changed
  const { data, error } = await supabase.from('expenses').select('id, created_by').in('id', changed.map(c => c.expense_id))
  if (error) console.error('Failed to load whose expenses these are', error)
  const authors = new Map((data ?? []).map(e => [e.id as string, e.created_by as string]))
  return changed.map(c => {
    const author = authors.get(c.expense_id)
    return author && !hidden.blocked.has(author) && !hidden.reported.expenses.has(c.expense_id) ? c : { ...c, title: HIDDEN_TITLE }
  })
}

/** Trip creator only (RPC enforces). */
export async function setTripManagerAction(stamp: Stamp, tripId: string, userId: string, manager: boolean): Promise<SettingReply | ReturnType<typeof writeError>> {
  if (!isStamp(stamp)) return { error: OLD_PAGE }
  const supabase = await createClient()
  const { data, error } = await supabase.rpc('save_trip_manager', { ...stampParams(stamp), p_trip_id: tripId, p_user_id: userId, p_manager: manager })
  if (error) {
    const known: Record<string, string> = {
      NOT_MEMBER: '你已經不在這個帳本裡。',
      NOT_OWNER: '只有帳本建立者可以設定管理者。',
      TARGET_UNAVAILABLE: '這位已經不在帳本裡，或已經刪除帳號。',
    }
    if (Object.hasOwn(known, error.message)) return { error: known[error.message] }
    console.error('Failed to set a trip manager', error)
    return writeError(error, '沒有設定成功，請再試一次。')
  }
  revalidatePath(`/trips/${tripId}`)
  return settingReply<{ manager: boolean }>(data, '這位的設定', ({ current }) =>
    `現在是${current.manager ? '管理者' : '一般成員'}，所以這次沒有變更。還是要${manager ? '設成管理者' : '取消管理者'}的話，請再按一次。`)
}

function reportMergeError(what: string, error: { message: string; code?: string } | null, sent: boolean): MergeError {
  const mapped = mergeError(error, sent)
  if (mapped.code === 'UNKNOWN') console.error(what, error)
  return mapped
}

async function notifyByCaller(
  startedAt: number, supabase: SupabaseClient, tripId: string, userId: string, payloadFor: (userName: string) => NotificationPayload,
) {
  try {
    const { data: { user } } = await supabase.auth.getUser()
    if (user) await notifyMembers(startedAt, supabase, tripId, user.id, userId, payloadFor)
  } catch (err) {
    console.error('Failed to notify members of a member change', err)
  }
}

function revalidateLedger(tripId: string) {
  revalidatePath(`/trips/${tripId}`)
  revalidatePath(`/trips/${tripId}/balance`)
}
