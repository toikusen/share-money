// src/lib/actions/members.ts
'use server'

import { createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { claimErrorMessage, offlineMemberErrorMessage } from '@/lib/utils/offline-member'
import { getRequestSiteUrl } from '@/lib/site-url'
import { sendPushToUsers } from '@/lib/push'
import { memberBoundPayload } from '@/lib/notify'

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

/** Binds (or merges) the offline member behind `token` to the signed-in account. */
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

  // Now a member, so RLS lets us read the trip and our own name.
  const [{ data: trip }, { data: me }] = await Promise.all([
    supabase.from('trips').select('created_by').eq('id', row.trip_id).single(),
    supabase.from('profiles').select('display_name').eq('id', user.id).single(),
  ])
  if (trip && trip.created_by !== user.id) {
    await sendPushToUsers([trip.created_by],
      memberBoundPayload(me?.display_name ?? '成員', row.offline_name, row.merged, row.trip_id))
  }

  revalidatePath('/trips')
  revalidatePath(`/trips/${row.trip_id}`)
  redirect(`/trips/${row.trip_id}`)
}

/** Trip creator only (RPC enforces); refused for merge bindings. */
export async function unbindMemberAction(tripId: string, userId: string) {
  const supabase = await createClient()
  const { error } = await supabase.rpc('unbind_member', { p_trip_id: tripId, p_user_id: userId })
  if (error) return { error: claimErrorMessage(error.message) }
  revalidatePath(`/trips/${tripId}`)
  revalidatePath(`/trips/${tripId}/balance`)
  return { success: true }
}
