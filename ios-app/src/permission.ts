import type { Device } from './device'
import type { Native, Permission } from './native'
import type { Session } from './session'

type Deps = {
  native: Pick<Native, 'noticePermission' | 'askForNotices'>
  session: Pick<Session, 'id'>
  device: Pick<Device, 'getState' | 'start'>
}

/** What the iPhone allows this app. It can change in its settings at any time, without a word to the app. */
export function createPermission({ native, session, device }: Deps) {
  const listeners = new Set<() => void>()
  let state: Permission | null = null
  let round = 0

  function set(next: Permission) {
    if (next === state) return
    state = next
    listeners.forEach(listener => listener())
  }
  /** null: cannot be read now, what was known stays */
  async function check(): Promise<Permission | null> {
    const mine = ++round
    const now = await native.noticePermission().then(answer => answer.state, () => null)
    if (now && mine === round) set(now)
    return now
  }
  /** Only when nothing is under way, and for the login that was there before asking */
  function startIfOff(login: string | null, now: Permission | null) {
    if (now === 'granted' && login && session.id() === login && device.getState() === 'off') void device.start(login)
  }

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    check,
    /** The app came back, perhaps from the settings of the iPhone */
    async again() {
      const login = session.id()
      startIfOff(login, await check())
    },
    async ask() {
      const login = session.id()
      const now = await native.askForNotices().then(answer => answer.state, () => null)
      // A look from while the question was open may be from before the answer.
      round++
      if (now) set(now)
      startIfOff(login, now)
    },
  }
}
