import type { Native, Phone } from '@app/native'

/** `on`: the server knows that this phone belongs to this login. Never said before it answered. */
export type NoticeState = 'off' | 'saving' | 'on' | 'refused'
type Reply = { success: true } | { error: string; final?: true; access?: string }
type Deps = {
  native: Pick<Native, 'phone' | 'registerForNotices' | 'unregisterForNotices'>
  save: (device: { token: string; environment: Phone['environment']; appVersion: string }) => Promise<Reply>
  /** The login the server last took this phone for, kept when the app is closed */
  memory: { get(): string | null; set(login: string | null): void }
}

const RETRY_MS = [5_000, 15_000, 60_000, 300_000]

/**
 * Makes this phone belong to whoever is signed in. The server is told with the
 * token of the phone, and only registering with Apple gives that. So the phone is
 * registered before the server answers, and unregistered again when it refuses or
 * cannot be asked; only the login that already had the phone stays registered.
 *
 * What is left: when the server never heard that the person before signed out,
 * notices for them can still arrive between registering and its answer. While the
 * app is closed or in the background iOS shows them. The app itself does nothing
 * with them (belongsTo).
 */
export function createDevice({ native, save, memory }: Deps) {
  const listeners = new Set<() => void>()
  let state: NoticeState = 'off'
  /** Another start or stop makes everything under way worthless */
  let round = 0
  let current: string | null = null
  let failures = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let token: string | null = null

  function set(next: NoticeState) {
    if (state === next) return
    state = next
    listeners.forEach(listener => listener())
  }

  async function attempt(login: string) {
    clearTimeout(timer)
    const mine = ++round
    const had = memory.get() === login
    if (!had) memory.set(null)
    set('saving')
    let reply: Reply
    try {
      const [phone, registered] = await Promise.all([native.phone(), native.registerForNotices()])
      if (mine !== round) return
      token = registered.token
      reply = await save({ token, environment: phone.environment, appVersion: phone.version })
    } catch {
      reply = { error: 'not registered' }
    }
    if (mine !== round) return
    if ('success' in reply) {
      failures = 0
      memory.set(login)
      set('on')
      return
    }
    const over = reply.final || reply.access === 'login'
    if (over) memory.set(null)
    if (over || !had) await native.unregisterForNotices().catch(() => {})
    if (mine !== round) return
    if (over) { set('refused'); return }
    timer = setTimeout(() => void attempt(login), RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)])
  }

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    token: () => token,
    /** Whether what arrives now is meant for this login */
    belongsTo: (login: string | null) => login !== null && memory.get() === login,
    /** After every start and login, once notices are allowed. */
    start(login: string) {
      current = login
      failures = 0
      return attempt(login)
    },
    /** The app came back or is online again: no need to wait any longer. */
    retry() {
      if (state === 'saving' && current && timer) { timer = undefined; void attempt(current) }
    },
    /** Signed out, or the login ended by itself. */
    async stop() {
      round++
      clearTimeout(timer)
      timer = undefined
      current = null
      memory.set(null)
      set('off')
      await native.unregisterForNotices().catch(() => {})
    },
  }
}
export type Device = ReturnType<typeof createDevice>
