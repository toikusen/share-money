import { cache } from 'react'
import { createClient } from '@/lib/supabase/server'
import { activitySeen, hidesAnything, titlesIn, toHidden, type Hidden } from '@/lib/utils/hide'

/**
 * What the caller does not want to see: whom they blocked and what they reported.
 * Throws when it cannot be read. Nobody may go on as if there was nothing.
 */
export const loadHidden = cache(async (): Promise<Hidden> => {
  const supabase = await createClient()
  const { data, error } = await supabase.rpc('my_hidden')
  if (error) throw error
  return toHidden(data)
})

/** Entries of the activity as the caller may see them, without the text of any note. */
export async function hideActivity<E extends Parameters<typeof activitySeen>[1][number]>(tripId: string, rows: E[]): Promise<E[]> {
  const hidden = await loadHidden()
  if (!hidesAnything(hidden)) return activitySeen(hidden, rows, { titles: [], names: [] })
  const supabase = await createClient()
  const { data, error } = await supabase.rpc('known_texts', { p_trip_id: tripId, p_titles: titlesIn(rows) })
  if (error) throw error
  const { titles, names } = (data ?? {}) as { titles?: unknown; names?: unknown }
  if (!Array.isArray(titles) || !Array.isArray(names)) throw new Error('Got no titles that may be shown')
  return activitySeen(hidden, rows, { titles, names })
}
