import type { createClient } from '@/lib/supabase/server'

type SupabaseClient = Awaited<ReturnType<typeof createClient>>

/** Where a photo is, as get_trip_avatars / get_my_avatar return it. */
type AvatarRow = { google_url: string | null; version: string | null }

/** The version changes with every upload, so the address can be cached for good. */
export const photoSrc = (userId: string, { google_url, version }: AvatarRow): string | null =>
  version ? `/avatars/${userId}/${version}` : google_url

/**
 * Photo address by user id, for the members of a trip who have one. Photos are
 * a nicety: when they can't be read everyone gets a letter avatar.
 */
export async function loadTripPhotos(supabase: SupabaseClient, tripId: string): Promise<Record<string, string>> {
  const { data, error } = await supabase.rpc('get_trip_avatars', { p_trip_id: tripId })
  if (error) console.error('Failed to load member photos', { tripId, error })
  const rows = (data ?? []) as (AvatarRow & { user_id: string })[]
  return Object.fromEntries(rows.flatMap(row => {
    const src = photoSrc(row.user_id, row)
    return src ? [[row.user_id, src]] : []
  }))
}
