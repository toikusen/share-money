// src/lib/actions/members.ts
'use server'

import { createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { offlineMemberErrorMessage } from '@/lib/utils/offline-member'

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
