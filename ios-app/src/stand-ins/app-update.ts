import type { AppLedger, AppTrips } from '@/lib/app-ledger'
import type { VersionCheck } from '@/lib/app-update'
import { session } from '@app/boot'
import { currentPath } from './next-navigation'
import { siteFetch } from './site-fetch'

/**
 * On the website "may the page refresh?" asks for the version, and the refresh
 * then fetches the data. Here the question fetches the data itself: `same` = it
 * is here, `unknown` = it is not, so lib/utils/refresh.ts still owes it, tries
 * again and says so. Showing it cannot fail any more. There is never a `new`.
 */
export type { VersionCheck }

/** `gone`: deleted, or no longer mine to see */
export type Page = { gone: string } | { trips: AppTrips } | { ledger: AppLedger }
const LIMIT_MS = 15_000

const shown = new Map<string, Page>()
const fetched = new Map<string, Page>()
const listeners = new Set<() => void>()
let newest: Promise<VersionCheck> | null = null
/** Somebody signed out: what is still on its way belongs to nobody */
let round = 0

const isTrips = (r: Partial<AppTrips>) => Array.isArray(r.trips)
const isLedger = (r: Partial<AppLedger>) => !!r.trip && Array.isArray(r.expenses) && Array.isArray(r.members) && 'settlement' in r

async function load(path: string): Promise<VersionCheck> {
  const mine = round, me = session.getState().user
  try {
    const response = await siteFetch(`/api/app${path}`, { cache: 'no-store', signal: AbortSignal.timeout(LIMIT_MS) })
    const result = (await response.json())?.result
    if (mine !== round || !result) return 'unknown'
    let page: Page | null = null
    if (response.status === 404 && typeof result.error === 'string') page = { gone: result.error }
    // Whose data it is comes with it: never show one person's to another.
    else if (response.ok && me && result.me === me) page = path === '/trips' ? (isTrips(result) ? { trips: result } : null) : isLedger(result) ? { ledger: result } : null
    if (!page) return 'unknown'
    fetched.set(path, page)
    return 'same'
  } catch {
    return 'unknown'
  }
}

/**
 * A request that began before something was saved does not have it. So whoever
 * asks waits for the newest request, and only that one's data is ever shown.
 */
function check(): Promise<VersionCheck> {
  const request: Promise<VersionCheck> = load(currentPath()).then(answer => (newest === request || !newest ? answer : newest))
  newest = request
  return request
}

export function showLatest() {
  const path = currentPath(), page = fetched.get(path)
  if (!page) return
  shown.set(path, page)
  fetched.delete(path)
  listeners.forEach(listener => listener())
}

/** What is known about a page, possibly from before; undefined = nothing yet. */
export const pageAt = (path: string): Page | undefined => shown.get(path)
export function subscribePages(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
export function forgetPages() {
  round++
  shown.clear()
  fetched.clear()
  listeners.forEach(listener => listener())
}

const nothing = () => {}
export const appUpdate = { check, checkIfDue: nothing, dismiss: nothing, remind: nothing, isOffered: () => false, subscribe: () => nothing }
export const pageAnswers = async () => true
