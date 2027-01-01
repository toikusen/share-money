import { cache } from 'react'
import { createClient } from '@/lib/supabase/server'
import { activitySeen, hidesAnything, titlesIn, toHidden, type Hidden, type HiddenRow } from '@/lib/utils/hide'

/**
 * What the caller does not want to see: whom they blocked and what they reported.
 * Throws when it cannot be read. Nobody may go on as if there was nothing.
 */
export const loadHidden = cache(async (): Promise<Hidden> => toHidden(await readHidden()))

const readHidden = cache(async (): Promise<unknown> => {
  const supabase = await createClient()
  const { data, error } = await supabase.rpc('my_hidden')
  if (error) throw error
  return data
})

/** For the settings: whom the caller blocked, and since when. null = could not be read. */
export async function loadBlocked(): Promise<HiddenRow['blocked'] | null> {
  try {
    await loadHidden()
    return ((await readHidden()) as HiddenRow).blocked.map(({ id, since }) => ({ id, since }))
  } catch (err) {
    console.error('Failed to load who is blocked', err)
    return null
  }
}

/** Whether somebody the caller blocked is in the ledger of this invite or claim link. Throws when that cannot be told. */
export async function blockedInLink(token: string): Promise<boolean> {
  const supabase = await createClient()
  const { data, error } = await supabase.rpc('blocked_in_link', { p_token: token })
  if (error || typeof data !== 'boolean') throw error ?? new Error('Got no answer about who is in there')
  return data
}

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
