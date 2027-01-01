type Deps = {
  history: Pick<History, 'state' | 'replaceState' | 'scrollRestoration'>
  /** How far the page is scrolled */
  at: () => number
  /** The browser stops at the end when the page is shorter than that. */
  to: (y: number) => void
}
/** One page on the way here. `there`: its content is on the screen, so how far it is scrolled means something */
type Visit = { key: string; there: boolean }

/**
 * Where somebody was on the pages they can go back to. Only in memory.
 *
 * Told by the entry of the history, not by the address: going back leads to an
 * entry that was there before, and everything that opens a page, a link as well
 * as a notice, makes a new one, which starts at the top.
 */
export function createPlaces({ history, at, to }: Deps) {
  const left = new Map<string, number>()

  function arrive(): Visit {
    // Of every entry its own: otherwise the browser scrolls too, before the content is there.
    history.scrollRestoration = 'manual'
    // The first entry has a name already (main.tsx). Not a number: this outlives the page, and would be given out twice.
    const key = typeof history.state === 'string' ? history.state : crypto.randomUUID()
    if (history.state !== key) history.replaceState(key, '')
    return { key, there: false }
  }
  let visit = arrive()

  function leave(from: Visit) {
    if (from !== visit || !from.there) return
    left.set(from.key, Math.max(0, at()))
    from.there = false
  }

  return {
    /** Another page was opened. Nothing to do when it was drawn before this was told (`shown`). */
    moved() {
      if (history.state === visit.key) return
      leave(visit)
      visit = arrive()
    },
    /** The content is there, perhaps long after the page was opened. Ends with what it gives back, before it goes. */
    shown() {
      // Drawn before the browser said that the address is another one: the page before has left already
      if (history.state !== visit.key) visit = arrive()
      const mine = visit
      mine.there = true
      to(left.get(mine.key) ?? 0)
      return () => leave(mine)
    },
    /** Somebody else is there, or nobody. */
    forget() {
      left.clear()
      visit = arrive()
    },
  }
}
export type Places = ReturnType<typeof createPlaces>
