import type { Found, Keeping } from './keeping'

const listeners = new Set<() => void>()
const tell = () => listeners.forEach(listener => listener())
let open = 0
let title = ''

/** Whether the page shows what was kept instead of what the server says now. Nobody may send anything from there. */
export const offline = {
  isOpen: () => open > 0,
  /** Of the ledger that is shown from there */
  title: () => title,
  subscribe(listener: () => void) {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  },
  /** Ends with what it gives back. */
  enter(name = '') {
    open++
    title = name
    tell()
    return () => { open--; title = ''; tell() }
  },
}

/** What was found of one page, for as long as it counts: whoever signed out or blocked somebody since does not see it any more. */
export function createReading(keeping: Pick<Keeping, 'open' | 'changes' | 'subscribe'>) {
  const readers = new Set<() => void>()
  let last: { path: string; changes: number; found: Found } | null = null
  let asked = 0
  return {
    async look(path: string): Promise<void> {
      const mine = ++asked, changes = keeping.changes()
      const found = await keeping.open(path)
      if (mine !== asked) return
      last = { path, changes, found }
      readers.forEach(reader => reader())
    },
    /** undefined = not read yet, or not since something changed */
    at: (path: string): Found | undefined => (last && last.path === path && last.changes === keeping.changes() ? last.found : undefined),
    subscribe(reader: () => void) {
      readers.add(reader)
      const stop = keeping.subscribe(reader)
      return () => { readers.delete(reader); stop() }
    },
  }
}
