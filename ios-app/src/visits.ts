import type { Session } from './session'

export type Offer = { path: string; text: string }
/** `refused`: nobody is signed in, so nothing came of it */
export type Arrival = 'opened' | 'offered' | 'refused'
type Deps = {
  session: Pick<Session, 'getState' | 'subscribe'>
  /** Something is being filled in or saved, and would be lost by leaving (filling.ts). `justIn`: nobody has pressed anything here yet */
  busy: (justIn: boolean) => boolean
  here: () => string
  open: (path: string) => void
  refresh: () => void
}

/**
 * Everything that wants to open a page from outside of the app. It never takes
 * away what somebody is filling in: then the page is only offered, and only to
 * the person who was there when it came.
 */
export function createVisits({ session, busy, here, open, refresh }: Deps) {
  const listeners = new Set<() => void>()
  let offer: (Offer & { user: string }) | null = null

  function set(next: typeof offer) {
    if (offer === next) return
    offer = next
    listeners.forEach(listener => listener())
  }
  session.subscribe(() => {
    const { phase, user } = session.getState()
    if (offer && (phase !== 'signedIn' || user !== offer.user)) set(null)
  })

  return {
    getState: (): Offer | null => offer,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    /** `text`: what came, as the offer says it. `justIn`: it waited for them to sign in */
    arrived(path: string, text: string, justIn = false): Arrival {
      const { phase, user } = session.getState()
      if (phase !== 'signedIn' || !user) return 'refused'
      if (path === here()) { set(null); refresh(); return 'opened' }
      if (busy(justIn)) { set({ path, text, user }); return 'offered' }
      set(null)
      open(path)
      return 'opened'
    },
    accept() {
      if (!offer) return
      const { path } = offer
      set(null)
      open(path)
    },
    dismiss: () => set(null),
    /** Another page was opened, perhaps the one that is offered */
    moved() { if (offer?.path === here()) set(null) },
  }
}
export type Visits = ReturnType<typeof createVisits>
