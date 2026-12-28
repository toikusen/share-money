// src/lib/actions/members.ts
'use server'

import { createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { claimErrorMessage, offlineMemberErrorMessage } from '@/lib/utils/offline-member'
import { getRequestSiteUrl } from '@/lib/site-url'
import { sendPushToUsers } from '@/lib/push'
import { MEMBER_BOUND_TTL, memberBoundPayload, pushRecipients } from '@/lib/notify'

type SupabaseClient = Awaited<ReturnType<typeof createClient>>

/**
 * Tells everyone else in the trip who took over an offline member. Best
 * effort: the binding is already committed (and in the activity log), so
 * nothing here may throw.
 */
async function notifyMemberBound(
  supabase: SupabaseClient, tripId: string, userId: string, offlineName: string, merged: boolean,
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
      pushRecipients(members, userId, offlineIds),
      memberBoundPayload(name, offlineName, merged, tripId),
      MEMBER_BOUND_TTL,
    )
  } catch (err) {
    console.error('Failed to notify members of a binding', err)
  }
}

export async function joinTripAction(inviteToken: string) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect(`/login?next=${encodeURIComponent(`/join/${inviteToken}`)}`)

  const { data, error } = await supabase.rpc('join_trip', {
    p_invite_token: inviteToken,
  })

  if (error) {
    if (error.message.includes('INVALID_TOKEN')) {
      redirect('/join/invalid')
    }
    return { error: error.message }
  }

  revalidatePath('/trips')
  revalidatePath(`/trips/${data}`)
  redirect(`/trips/${data}`)
}

/** Joins and takes over one offline member (「你是裡面的哪一位？」), all or nothing. */
export async function joinTripAsAction(inviteToken: string, offlineId: string) {
  const joinPath = `/join/${encodeURIComponent(inviteToken)}`
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect(`/login?next=${encodeURIComponent(joinPath)}`)

  const { data, error } = await supabase.rpc('join_trip_as', { p_invite_token: inviteToken, p_offline_id: offlineId })
  const row = (data as { trip_id: string; offline_name: string; already_done: boolean }[] | null)?.[0]
  if (error || !row) {
    if (error?.message.includes('INVALID_TOKEN')) redirect('/join/invalid')
    const code = error?.message.match(/^[A-Z_]{6,}$/)?.[0]
    if (!code) console.error('Failed to join as an offline member', error)
    redirect(`${joinPath}?error=${code ?? 'JOIN_FAILED'}`)
  }

  // already_done = double click or retry: everyone was told the first time.
  if (!row.already_done) await notifyMemberBound(supabase, row.trip_id, user.id, row.offline_name, false)

  revalidatePath('/trips')
  revalidatePath(`/trips/${row.trip_id}`)
  redirect(`/trips/${row.trip_id}`)
}

export async function addOfflineMemberAction(tripId: string, name: string) {
  const supabase = await createClient()
  const { error } = await supabase.rpc('add_offline_member', { p_trip_id: tripId, p_name: name })
  if (error) return { error: offlineMemberErrorMessage(error.message, name.trim()) }
  revalidatePath(`/trips/${tripId}`)
  return { success: true }
}

export async function renameOfflineMemberAction(tripId: string, offlineId: string, name: string) {
  const supabase = await createClient()
  const { error } = await supabase.rpc('rename_offline_member', { p_offline_id: offlineId, p_name: name })
  if (error) return { error: offlineMemberErrorMessage(error.message, name.trim()) }
  revalidatePath(`/trips/${tripId}`)
  return { success: true }
}

export async function removeOfflineMemberAction(tripId: string, offlineId: string, name: string) {
  const supabase = await createClient()
  const { error } = await supabase.rpc('remove_offline_member', { p_offline_id: offlineId })
  if (error) return { error: offlineMemberErrorMessage(error.message, name) }
  revalidatePath(`/trips/${tripId}`)
  return { success: true }
}

/** Trip creator only (RPC enforces). Re-issuing invalidates the previous link. */
export async function createMemberClaimAction(offlineId: string) {
  const supabase = await createClient()
  const { data, error } = await supabase.rpc('create_member_claim', { p_offline_id: offlineId })
  if (error) return { error: claimErrorMessage(error.message) }
  return { url: `${await getRequestSiteUrl()}/claim/${data}` }
}

/** Binds the offline member behind `token` to the signed-in account; refused for someone already in the trip. */
export async function claimOfflineMemberAction(token: string) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect(`/login?next=${encodeURIComponent(`/claim/${token}`)}`)

  const { data, error } = await supabase.rpc('claim_offline_member', { p_token: token })
  const row = (data as { trip_id: string; offline_name: string; merged: boolean }[] | null)?.[0]
  if (error || !row) {
    const code = error?.message.match(/[A-Z_]{6,}/)?.[0] ?? 'UNKNOWN'
    redirect(`/claim/${encodeURIComponent(token)}?error=${code}`)
  }

  await notifyMemberBound(supabase, row.trip_id, user.id, row.offline_name, row.merged)

  revalidatePath('/trips')
  revalidatePath(`/trips/${row.trip_id}`)
  redirect(`/trips/${row.trip_id}`)
}

/** Trip creator only (RPC enforces); refused for merges from before 0030. */
export async function unbindMemberAction(tripId: string, userId: string) {
  const supabase = await createClient()
  const { error } = await supabase.rpc('unbind_member', { p_trip_id: tripId, p_user_id: userId })
  if (error) return { error: claimErrorMessage(error.message) }
  revalidatePath(`/trips/${tripId}`)
  revalidatePath(`/trips/${tripId}/balance`)
  return { success: true }
}
