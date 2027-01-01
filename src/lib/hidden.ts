import { cache } from 'react'
import { createClient } from '@/lib/supabase/server'
import { activitySeen, HIDDEN_NAME, hidesAnything, hidesPerson, NOTHING_KNOWN, titlesIn, toHidden, toKnown, type Hidden, type HiddenByMe, type HiddenRow, type KnownTexts } from '@/lib/utils/hide'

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

/** For the settings: whom the caller blocked, since when, and how much they reported is hidden. null = could not be read. */
export async function loadBlocked(): Promise<HiddenByMe | null> {
  try {
    await loadHidden()
    const { blocked, reported } = (await readHidden()) as HiddenRow
    // Taken as 0, nobody would learn why their notices say so little
    if (!Number.isInteger(reported)) throw new Error('Got no number of what was reported')
    return { people: blocked.map(({ id, since }) => ({ id, since })), reported }
  } catch (err) {
    console.error('Failed to load what is hidden for the settings', err)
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
  if (!hidesAnything(hidden)) return activitySeen(hidden, rows, NOTHING_KNOWN)
  return activitySeen(hidden, rows, await knownTexts(tripId, titlesIn(rows)))
}

/** 「綁定自」: who took over which offline member, as the caller may see it. */
export async function hideBindings<B extends { user_id: string; offline_name: string }>(tripId: string, bindings: B[]): Promise<B[]> {
  const hidden = await loadHidden()
  if (bindings.length === 0 || !hidesAnything(hidden)) return bindings
  const { names } = await knownTexts(tripId, [])
  return bindings.map(b => (hidesPerson(hidden, b.user_id) || names.includes(b.offline_name) ? { ...b, offline_name: HIDDEN_NAME } : b))
}

async function knownTexts(tripId: string, titles: string[]): Promise<KnownTexts> {
  const supabase = await createClient()
  const { data, error } = await supabase.rpc('known_texts', { p_trip_id: tripId, p_titles: titles })
  if (error) throw error
  return toKnown(data)
}
