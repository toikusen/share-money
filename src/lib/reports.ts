import { createAdminClient } from '@/lib/supabase/admin'
import type { Waiting } from '@/lib/utils/reports'

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

/**
 * Who handles reports: REPORT_HANDLERS, user ids with commas in between. Nobody
 * when it is not set. One that is no id is left out, and not written to the log.
 */
export function reportHandlers(): string[] {
  const ids = (process.env.REPORT_HANDLERS ?? '').split(',').map(id => id.trim().toLowerCase()).filter(Boolean)
  const good = ids.filter(id => UUID.test(id))
  if (good.length < ids.length) console.error('REPORT_HANDLERS: left out what is no user id', { count: ids.length - good.length })
  return [...new Set(good)]
}

/** How many reports are open, only for who handles them. `undefined`: not theirs to know. `null`: could not be read. */
export async function reportsFor(userId: string): Promise<Waiting | null | undefined> {
  if (!reportHandlers().includes(userId)) return undefined
  try {
    const { data, error } = await createAdminClient().rpc('reports_waiting')
    if (error) throw error
    const { waiting, oldest } = data as { waiting: number; oldest: string | null }
    if (!Number.isInteger(waiting)) throw new Error('Got no number of reports')
    const since = oldest === null ? NaN : Date.parse(oldest)
    return { waiting, hours: Number.isNaN(since) ? null : Math.max(0, Math.floor((Date.now() - since) / 3_600_000)) }
  } catch (err) {
    console.error('Failed to count the reports', err)
    return null
  }
}
