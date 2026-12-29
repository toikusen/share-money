import { isSignedOut } from '@/lib/utils/access'

/** One login. `id` stays the same when its token is renewed. */
export type Login = { access: string; refresh: string; expiresAt: number; user: string; id: string }
/**
 * `locked`: the Keychain could not be read, so nobody knows whether somebody is
 * signed in. `expired`: the login ended without the user asking for it.
 */
export type Phase = 'starting' | 'locked' | 'signedOut' | 'signedIn' | 'expired'
export type State = { phase: Phase; user: string | null }
export type Refused = { access: 'login' | 'unknown' }

type Store = {
  read(key: string): Promise<string | undefined>
  write(key: string, value: string): Promise<void>
  erase(key: string): Promise<void>
}
type Deps = {
  store: Store
  /** Asks Supabase Auth. `path` starts after /auth/v1 */
  ask: (path: string, init: RequestInit) => Promise<Response>
  now?: () => number
  /** Runs with the token of the login that is being left, while it still counts */
  leave?: (login: Login) => Promise<boolean>
}

const LOGIN = 'login'
/** Signed out here, but the server has not heard of it yet */
const LEAVING = 'leaving'
/** Renewed this long before it ends, so that it is still good when it arrives */
const EARLY_MS = 60_000
const LIMIT_MS = 10_000

/** Resolves to `late` instead when it takes too long. */
export function within<T, L>(ms: number, work: Promise<T>, late: L): Promise<T | L> {
  let timer: ReturnType<typeof setTimeout>
  return Promise.race([work, new Promise<L>(done => { timer = setTimeout(() => done(late), ms) })]).finally(() => clearTimeout(timer))
}

function claims(token: string): Record<string, unknown> {
  const part = token.split('.')[1] ?? ''
  const bytes = Uint8Array.from(atob(part.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))
  return JSON.parse(new TextDecoder().decode(bytes))
}

/** What Auth answers to a sign-in or a renewal. Throws when something is missing: half a login is none. */
export function toLogin(body: unknown, now: number): Login {
  const { access_token, refresh_token, expires_in } = (body ?? {}) as Record<string, unknown>
  if (typeof access_token !== 'string' || typeof refresh_token !== 'string' || !refresh_token || typeof expires_in !== 'number') throw new Error('Not a login')
  const { sub, session_id } = claims(access_token)
  if (typeof sub !== 'string' || !sub || typeof session_id !== 'string' || !session_id) throw new Error('Not a login')
  // Counted from here: the clock of the phone may be off.
  return { access: access_token, refresh: refresh_token, expiresAt: now + expires_in * 1000, user: sub, id: session_id }
}

/**
 * The only place that keeps, renews and ends the login. A refresh token counts
 * once, so everybody who needs a token asks here and waits for the same renewal.
 */
export function createSession({ store, ask, now = Date.now, leave = async () => false }: Deps) {
  const listeners = new Set<() => void>()
  let state: State = { phase: 'starting', user: null }
  let login: Login | null = null
  let renewing: Promise<Login | Refused> | null = null

  function set(phase: Phase, user: string | null) {
    state = { phase, user }
    listeners.forEach(listener => listener())
  }

  /** What Auth says to a refresh token: another login, that it has ended, or nothing usable. */
  async function renewOnce(old: Login): Promise<Login | Refused> {
    try {
      const response = await within(LIMIT_MS, ask('/token?grant_type=refresh_token', { method: 'POST', body: JSON.stringify({ refresh_token: old.refresh }) }), null)
      if (!response) return { access: 'unknown' }
      const body = await response.json().catch(() => null)
      if (response.ok) return toLogin(body, now())
      const code = body?.error_code ?? (typeof body?.code === 'string' ? body.code : undefined)
      return { access: isSignedOut({ status: response.status, code }) ? 'login' : 'unknown' }
    } catch {
      return { access: 'unknown' }
    }
  }

  function renew(old: Login): Promise<Login | Refused> {
    renewing ??= renewOnce(old).then(async result => {
      // Signed out, or somebody else signed in, meanwhile
      if (login !== old) return login ?? { access: 'login' as const }
      if ('refresh' in result) {
        login = result
        // Still good without it, until the app is closed
        await store.write(LOGIN, JSON.stringify(result)).catch(() => console.error('The login could not be kept'))
      } else if (result.access === 'login') {
        login = null
        await store.erase(LOGIN).catch(() => {})
        set('expired', old.user)
      }
      return result
    }).finally(() => { renewing = null })
    return renewing
  }

  /** Tells the server about a sign-out it has not heard of. True when nothing is left to tell. */
  async function finishLeaving(): Promise<boolean> {
    try {
      const raw = await store.read(LEAVING)
      if (!raw) return true
      let old = JSON.parse(raw) as Login
      if (old.expiresAt - now() < EARLY_MS) {
        const fresh = await renewOnce(old)
        if ('access' in fresh && !('refresh' in fresh)) {
          if (fresh.access === 'unknown') return false
          await store.erase(LEAVING)
          return true
        }
        old = fresh as Login
        await store.write(LEAVING, JSON.stringify(old))
      }
      await within(LIMIT_MS / 2, leave(old).catch(() => false), false)
      // local: only this login. Without it the website would be signed out too.
      const response = await within(LIMIT_MS / 2, ask('/logout?scope=local', { method: 'POST', headers: { authorization: `Bearer ${old.access}` } }).catch(() => null), null)
      if (!response || !(response.ok || [401, 403, 404].includes(response.status))) return false
      await store.erase(LEAVING)
      return true
    } catch {
      return false
    }
  }

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    /** Which login this is, or null */
    id: () => login?.id ?? null,

    async start() {
      let raw: string | undefined
      try { raw = await store.read(LOGIN) } catch { set('locked', null); return }
      try { login = raw ? JSON.parse(raw) as Login : null } catch { login = null }
      set(login ? 'signedIn' : 'signedOut', login?.user ?? null)
      void finishLeaving()
    },

    /** A token that counts, or why there is none. `not`: this one was just refused. */
    async token(not?: string): Promise<string | Refused> {
      const mine = login
      if (!mine) return { access: state.phase === 'starting' || state.phase === 'locked' ? 'unknown' : 'login' }
      if (mine.access !== not && mine.expiresAt - now() > EARLY_MS) return mine.access
      const result = await renew(mine)
      return 'refresh' in result ? result.access : result
    },

    /** After signing in, with what Auth answered. */
    async begin(body: unknown) {
      const next = toLogin(body, now())
      // Before anybody else uses this phone. Whoever was here before gets nothing more.
      await finishLeaving()
      await store.write(LOGIN, JSON.stringify(next))
      login = next
      set('signedIn', next.user)
    },

    /** Always ends with nobody signed in here, also without a connection. */
    async signOut() {
      const old = login
      login = null
      if (old) await store.write(LEAVING, JSON.stringify(old)).catch(() => {})
      await store.erase(LOGIN).catch(() => {})
      set('signedOut', null)
      await finishLeaving()
    },
    finishLeaving,
  }
}
export type Session = ReturnType<typeof createSession>
