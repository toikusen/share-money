import type { VersionCheck } from '@/lib/app-update'
import { keeping, session } from '@app/boot'
import { deletion } from '@app/deletion'
import { dataOf, readPage, type Page } from '@app/routes'
import { currentPath } from './next-navigation'
import { siteFetch } from './site-fetch'

/**
 * On the website "may the page refresh?" asks for the version, and the refresh
 * then fetches the data. Here the question fetches the data itself: `same` = it
 * is here, `unknown` = it is not, so lib/utils/refresh.ts still owes it, tries
 * again and says so. Showing it cannot fail any more. There is never a `new`.
 */
export type { VersionCheck }

const LIMIT_MS = 15_000

/** By where the data comes from, so that a ledger and its settlement are never from two moments */
const shown = new Map<string, Page>()
const fetched = new Map<string, Page>()
const listeners = new Set<() => void>()
let newest: Promise<VersionCheck> | null = null
/** Somebody signed out: what is still on its way belongs to nobody */
let round = 0
/** How many writes have come to an end; whatever was asked for before may not have them */
let writes = 0
/** How many are still waiting for their answer */
let underWay = 0

async function load(path: string): Promise<VersionCheck> {
  const source = dataOf(path), mine = round, before = writes, me = session.getState().user
  const ticket = keeping.asks()
  const askedAfterDeleting = deletion.get() === 'sent'
  try {
    const response = await siteFetch(`/api/app${source}`, { cache: 'no-store', signal: AbortSignal.timeout(LIMIT_MS) })
    const result = (await response.json())?.result
    if (mine !== round || !result) return 'unknown'
    let page: Page | null = null
    if (response.status === 404 && typeof result.error === 'string') { page = { gone: result.error }; void keeping.gone(source, ticket) }
    // Whose data it is comes with it: never show one person's to another.
    else if (response.ok && me && result.me === me) page = readPage(path, result)
    if (!page) return 'unknown'
    if (!('gone' in page)) void keeping.answered(source, result, ticket).then(() => { if (keeping.needsList()) return readList() })
    // Asked for after the deletion was sent, nothing was under way since, and the account is there
    if (askedAfterDeleting && before === writes && underWay === 0 && 'settings' in page && !page.settings.deleted) deletion.set(null)
    // Nobody will ask again for a page that was left, so it may not come back without what was saved.
    if (before !== writes && source !== dataOf(currentPath())) return 'unknown'
    fetched.set(source, page)
    return 'same'
  } catch {
    return 'unknown'
  }
}

let listing = false
/** The list of ledgers, only for what is kept: it says whose ledgers are still mine, and whether something was hidden elsewhere. */
async function readList(): Promise<void> {
  if (listing) return
  listing = true
  const ticket = keeping.asks(), me = session.getState().user
  try {
    const response = await siteFetch('/api/app/trips', { cache: 'no-store', signal: AbortSignal.timeout(LIMIT_MS) })
    const result = (await response.json())?.result
    if (response.ok && me && result?.me === me && readPage('/trips', result)) await keeping.answered('/trips', result, ticket)
  } catch { /* asked again the next time the app comes back */ } finally { listing = false }
}
/** After every login, and whenever the app comes back: also when a notice leads right into one ledger. The list itself is asked for anyway. */
export async function checkKept(): Promise<void> {
  if (await keeping.any() && currentPath() !== '/trips') await readList()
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
  const source = dataOf(currentPath()), page = fetched.get(source)
  if (!page) return
  shown.set(source, page)
  fetched.delete(source)
  listeners.forEach(listener => listener())
}

/** What is known about a page, possibly from before; undefined = nothing yet. */
export const pageAt = (path: string): Page | undefined => shown.get(dataOf(path))
export function subscribePages(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
export const writeBegins = () => { underWay++ }
/**
 * After every write, also one without an answer: a page that was left would come
 * back as it was before, and 記錄我已付款 could be pressed for the same money again.
 */
export function forgetOtherPages() {
  writes++
  underWay--
  const here = dataOf(currentPath())
  for (const pages of [shown, fetched]) for (const source of pages.keys()) if (source !== here) pages.delete(source)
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
