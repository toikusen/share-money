import { inviteIn, type Invite } from './invite'
import type { Session, State } from './session'
import type { Visits } from './visits'

type Deps = {
  session: Pick<Session, 'getState' | 'subscribe'>
  visits: Pick<Visits, 'arrived'>
  invite: Pick<Invite, 'keep' | 'claim'>
  /** Our website: links of any other are not for us */
  site: string
  /** Shows the list, with no way back to what somebody else had opened */
  startOver: () => void
}

/** `inviteIn` looks for a link anywhere in a text. Here the address itself has to be one of `site`, not something inside of it. */
function isOf(site: string, url: string): boolean {
  try { return new URL(url).origin === site } catch { return false }
}

/**
 * An invite link that was tapped outside of the app. It only ever opens the page
 * of the invite; joining takes a button there.
 *
 * One that cannot be opened yet waits in memory for the login. It is for whoever
 * was signed in, or whose login had just ended, when it came; only when there was
 * nobody it is for the next one. The same goes for the field it is kept in
 * (invite.ts), which outlives the app.
 */
export function createLinks({ session, visits, invite, site, startOver }: Deps) {
  const listeners = new Set<() => void>()
  /** `of`: whose it is. null = nobody was signed in; undefined = the login is not read yet */
  let waiting: { path: string; of?: string | null } | null = null
  let last: State = session.getState()
  /** Their pages are on the screen, and the sign-in page, which is a window too, is not */
  let inside = false

  function wait(next: typeof waiting) {
    const changed = !next !== !waiting
    waiting = next
    if (changed) listeners.forEach(listener => listener())
  }
  function keep(path: string, user: string | null) {
    // The error could quote the link.
    try { invite.keep(site + path, user) } catch { console.error('The invite could not be kept') }
  }
  function settle() {
    if (waiting && inside && visits.arrived(waiting.path, '有一條邀請連結') !== 'refused') wait(null)
  }

  session.subscribe(() => {
    const now = session.getState(), before = last
    last = now
    if (now.phase !== 'signedIn') inside = false
    if (now.phase === 'starting' || now.phase === 'locked') return
    // Whoever signs out takes it along.
    if (now.phase === 'signedOut' && (before.phase === 'signedIn' || before.phase === 'expired')) wait(null)
    if (now.phase === 'signedIn' && now.user) {
      invite.claim(now.user)
      if (waiting?.of === null) waiting = { ...waiting, of: now.user }
      if (waiting?.of && waiting.of !== now.user) wait(null)
      if (before.user && before.user !== now.user) startOver()
    }
    if (waiting && waiting.of === undefined) {
      waiting = { ...waiting, of: now.user }
      keep(waiting.path, now.user)
    }
  })

  return {
    /** Whether one waits for somebody to sign in */
    getState: () => waiting !== null,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    arrived({ url }: { url: string }) {
      const path = isOf(site, url) ? inviteIn(url, site) : null, { phase, user } = session.getState()
      if (!path) return
      if (phase === 'starting' || phase === 'locked') { wait({ path }); return }
      keep(path, user)
      wait({ path, of: user })
      settle()
    },
    /** The pages of whoever signed in are on the screen now. */
    entered() {
      inside = true
      settle()
    },
  }
}
