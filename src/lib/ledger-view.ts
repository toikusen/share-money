import { useMemo, useSyncExternalStore } from 'react'

/**
 * How someone left the ledger page: the day they picked, the days they opened
 * and where the chart was. Kept for the browser tab, so it survives a data
 * refresh, a reload, and going to the settlement page and back. Opening a
 * ledger from the list starts afresh (forgetLedgerView).
 */
export type LedgerView = {
  tripId: string
  /** The day it was saved: tomorrow the page starts with that day again */
  today: string
  day: string
  open: string[]
  tab: 'all' | 'mine'
  /** Leftmost bar and how much of it is scrolled away: still right when bars are added before it */
  rail: { day: string; by: number } | null
}

const KEY = 'ledger-view'
const listeners = new Set<() => void>()
/** Used when the browser refuses storage, also when it only refuses to write */
let memory: string | null = null
let stored = true

function read(): string | null {
  if (!stored) return memory
  try { return sessionStorage.getItem(KEY) } catch { return memory }
}

function write(value: string | null) {
  memory = value
  try {
    if (value === null) sessionStorage.removeItem(KEY)
    else sessionStorage.setItem(KEY, value)
    stored = true
  } catch { stored = false }
}

function parse(raw: string | null, tripId: string): LedgerView | null {
  if (!raw) return null
  try {
    const view = JSON.parse(raw) as LedgerView
    const valid = view.tripId === tripId && /^\d{4}-\d\d-\d\d$/.test(view.day) && Array.isArray(view.open)
    return valid ? view : null
  } catch { return null }
}

export const readLedgerView = (tripId: string): LedgerView | null => parse(read(), tripId)

export function saveLedgerView(view: LedgerView) {
  write(JSON.stringify(view))
  listeners.forEach(listener => listener())
}

/** Scrolling is remembered without rendering anything. */
export function saveRail(tripId: string, rail: LedgerView['rail']) {
  const view = readLedgerView(tripId)
  if (view) write(JSON.stringify({ ...view, rail }))
}

export const forgetLedgerView = () => write(null)

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** null on the server, and until the page saved one */
export function useLedgerView(tripId: string): LedgerView | null {
  const raw = useSyncExternalStore(subscribe, read, () => null)
  return useMemo(() => parse(raw, tripId), [raw, tripId])
}
