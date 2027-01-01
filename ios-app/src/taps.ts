import type { Device } from './device'
import type { Session } from './session'

type Notice = { url: string; opened: boolean }
type Deps = {
  session: Pick<Session, 'getState' | 'id' | 'subscribe'>
  device: Pick<Device, 'getState' | 'belongsTo' | 'subscribe'>
  open: (url: string) => void
  refresh: () => void
  /** What the user is looking at. Once that is something else, a tap from before may not take its place. */
  view: () => string
  now?: () => number
}

/** Later than this nobody expects the page to change any more. */
const LIMIT_MS = 15_000

/**
 * What to do with a notice. One may be meant for whoever had this phone before,
 * so it only counts once the server said that the phone belongs to this login.
 *
 * A tap that starts the app arrives before the login was read. It waits until
 * the login is known and the phone is certain to be its; it is dropped when
 * that turns out not to be so, when that login ends, and when it took too long.
 */
export function createTaps({ session, device, open, refresh, view, now = Date.now }: Deps) {
  let waiting: { url: string; login: string | null; view: string; at: number } | null = null

  function settle() {
    if (!waiting) return
    const { phase } = session.getState(), id = session.id()
    if (phase === 'starting' || phase === 'locked') return
    waiting.login ??= id
    if (phase !== 'signedIn' || !id || waiting.login !== id || device.getState() === 'refused' || view() !== waiting.view) { waiting = null; return }
    if (!device.belongsTo(id)) return
    const { url, at } = waiting, took = now() - at
    waiting = null
    // Compared, not timed: a timer stands still while the app is in the background. Below zero the clock was set back.
    if (took >= 0 && took <= LIMIT_MS) open(url)
  }
  session.subscribe(settle)
  device.subscribe(settle)

  return {
    arrived({ url, opened }: Notice) {
      const { phase } = session.getState()
      if (phase === 'starting' || phase === 'locked') { if (opened) waiting = { url, login: null, view: view(), at: now() }; return }
      if (!device.belongsTo(session.id())) return
      if (opened) open(url)
      else refresh()
    },
    /** The server will not be asked whose phone this is: notices are not allowed. */
    drop() { waiting = null },
  }
}
