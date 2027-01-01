import { isSignedOut } from '@/lib/utils/access'

/** One login. `id` stays the same when its token is renewed. */
export type Login = {
  access: string; refresh: string; expiresAt: number; user: string; id: string
  /** Apple's id for the person, when this login came from signing in with Apple */
  apple?: string
}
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
/** A list: everybody who signed out here without the server having heard of it yet */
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

function isLogin(value: unknown): value is Login {
  const { access, refresh, expiresAt, user, id } = (value ?? {}) as Record<string, unknown>
  return [access, refresh, user, id].every(part => typeof part === 'string' && part) && typeof expiresAt === 'number'
}

/** What is usable of what was kept: a list, or one login as earlier versions kept it. */
function loginsIn(raw: string | undefined): Login[] {
  try { return [JSON.parse(raw || '[]')].flat().filter(isLogin) } catch { return [] }
}

/**
 * The only place that keeps, renews and ends the login. A refresh token counts
 * once, so everybody who needs a token asks here and waits for the same renewal.
 */
export function createSession({ store, ask, now = Date.now, leave = async () => false }: Deps) {
  const listeners = new Set<() => void>()
  let state: State = { phase: 'starting', user: null }
  let login: Login | null = null
  /** Ids of logins that this one took the place of (`replace`): what they asked for is still asked by the same person */
  const replaced = new Set<string>()
  /** Under way, and for which login: nobody waits for the renewal of somebody else's */
  let renewing: { old: Login; result: Promise<Login | Refused> } | null = null
  /** Every login whose renewal has no answer yet, also of those who left meanwhile. Each ends within LIMIT_MS. */
  const renewals = new Map<Login, Promise<unknown>>()
  /** What LEAVING says, once it was read. This is what counts: writing it may fail. */
  let leaving: Login[] = []
  let leavingRead = false
  let finishing: Promise<boolean> | null = null
  /** What `finishing` had its turn with */
  let tried = new Set<Login>()
  /** One change of the Keychain after the other */
  let turn: Promise<unknown> = Promise.resolve()

  function inTurn(work: () => Promise<void>): Promise<void> {
    const done = turn.then(work)
    turn = done.catch(() => {})
    return done
  }

  /** Fails when it cannot be read now. Damaged for good is the same as nothing there. */
  const read = (key: string) => store.read(key).catch(error => { if (error?.message === 'unreadable') return undefined; throw error })

  const keep = (next: Login) => inTurn(() => store.write(LOGIN, JSON.stringify(next)))

  /** Removes this login from the Keychain, and never the one of somebody who came after it. */
  const drop = (id: string) => inTurn(async () => {
    if (loginsIn(await read(LOGIN)).some(kept => kept.id === id)) await store.erase(LOGIN)
  })

  async function readLeaving() {
    if (leavingRead) return
    const kept = loginsIn(await read(LEAVING))
    if (leavingRead) return
    leaving = [...kept.filter(old => !leaving.some(l => l.id === old.id)), ...leaving]
    leavingRead = true
  }

  /** Keeps the list as it is by then. Not before it was read, or the others on it would be lost. */
  const keepLeaving = () => inTurn(async () => {
    await readLeaving()
    await (leaving.length ? store.write(LEAVING, JSON.stringify(leaving)) : store.erase(LEAVING))
  }).catch(() => console.error('The list of sign-outs could not be kept'))

  function set(phase: Phase, user: string | null) {
    state = { phase, user }
    listeners.forEach(listener => listener())
  }

  /** What Auth says to a refresh token: another login, that it has ended, or nothing usable. */
  async function renewOnce(old: Login): Promise<Login | Refused> {
    try {
      // Together with the body: it may never end although the server began to answer.
      const answer = await within(LIMIT_MS, (async () => {
        const response = await ask('/token?grant_type=refresh_token', { method: 'POST', body: JSON.stringify({ refresh_token: old.refresh }) })
        return { response, body: await response.json().catch(() => null) }
      })(), null)
      if (!answer) return { access: 'unknown' }
      const { response, body } = answer
      if (response.ok) return { ...toLogin(body, now()), ...(old.apple && { apple: old.apple }) }
      const code = body?.error_code ?? (typeof body?.code === 'string' ? body.code : undefined)
      return { access: isSignedOut({ status: response.status, code }) ? 'login' : 'unknown' }
    } catch {
      return { access: 'unknown' }
    }
  }

  function renew(old: Login): Promise<Login | Refused> {
    if (renewing?.old === old) return renewing.result
    const result = renewOnce(old).then(async result => {
      renewals.delete(old)
      // Signed out, or somebody else signed in, meanwhile
      if (login !== old) {
        if (login?.id === old.id) return login
        // Only to end that login with it: whoever left never comes back in.
        if ('refresh' in result && leaving.some(l => l.id === old.id)) {
          leaving = leaving.map(l => l.id === old.id ? result : l)
          void keepLeaving()
        }
        // Once more after the round that waited for this: when it brought nothing, nobody waits for another try.
        const again = () => void finishLeaving()
        if (finishing) void finishing.then(again)
        else again()
        return { access: 'login' as const }
      }
      if ('refresh' in result) {
        login = result
        // Still good without it, until the app is closed
        await keep(result).catch(() => console.error('The login could not be kept'))
      } else if (result.access === 'login') {
        login = null
        await drop(old.id).catch(() => {})
        set('expired', old.user)
      }
      return result
    }).finally(() => { if (renewing?.old === old) renewing = null })
    renewals.set(old, result)
    renewing = { old, result }
    return result
  }

  /** Tells the server about one sign-out, and takes it off the list once that is certain. */
  async function tell(left: Login) {
    // While the Keychain still has the login, the list has to say that it does not count.
    const dropped = await drop(left.id).then(() => true, () => false)
    // A renewal from before the sign-out may have brought a newer token by now.
    let old = leaving.find(l => l.id === left.id) ?? left
    tried.add(old)
    const onItsWay = () => [...renewals].find(([l]) => l.id === old.id)?.[1]
    const coming = old.expiresAt - now() < EARLY_MS && onItsWay()
    if (coming) {
      // A refresh token counts once, so this waits for that renewal instead of asking too.
      await coming
      const newer = leaving.find(l => l.id === old.id)
      if (!newer || newer === old) return
      tried.add(newer)
      old = newer
    } else if (old.expiresAt - now() < EARLY_MS) {
      const fresh = await renewOnce(old)
      if ('refresh' in fresh) {
        leaving = leaving.map(l => l.id === old.id ? fresh : l)
        tried.add(fresh)
        old = fresh
        await keepLeaving()
      } else if (fresh.access === 'unknown') return
      else return off()
    }
    await within(LIMIT_MS / 2, leave(old).catch(() => false), false)
    // local: only this login. Without it the website would be signed out too.
    const response = await within(LIMIT_MS / 2, ask('/logout?scope=local', { method: 'POST', headers: { authorization: `Bearer ${old.access}` } }).catch(() => null), null)
    if (response?.ok) return off()
    if (!response || ![401, 403, 404].includes(response.status)) return
    // Refused says that it has ended only when there is no newer token of it. That one has its turn in the same round.
    const newer = onItsWay()
    if (newer) await newer
    else if (leaving.includes(old)) await off()

    async function off() {
      if (!dropped) return
      leaving = leaving.filter(l => l.id !== old.id)
      await keepLeaving()
    }
  }

  /**
   * Tells the server about the sign-outs it has not heard of. True when nothing is
   * left to tell. Runs once at a time; what is added meanwhile has its turn too.
   */
  function finishLeaving(): Promise<boolean> {
    finishing ??= (async () => {
      const readable = await readLeaving().then(() => true, () => false)
      tried = new Set()
      for (;;) {
        const next = leaving.filter(l => !tried.has(l))
        if (!next.length) break
        next.forEach(l => tried.add(l))
        await Promise.all(next.map(l => tell(l).catch(() => {})))
      }
      // In the same step as the last look at the list, so that nothing can be added in between.
      finishing = null
      return readable && !leaving.length
    })()
    return finishing
  }

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    /** Which login this is, or null */
    id: () => login?.id ?? null,
    apple: () => login?.apple ?? null,

    async start() {
      let kept: Login | undefined
      try {
        kept = loginsIn(await read(LOGIN))[0]
        await readLeaving()
      } catch { set('locked', null); return }
      // Signed out before, only the Keychain did not let go of it
      login = kept && !leaving.some(l => l.id === kept.id) ? kept : null
      set(login ? 'signedIn' : 'signedOut', login?.user ?? null)
      void finishLeaving()
    },

    /**
     * A token that counts, or why there is none. `not`: this one was just refused.
     * `of`: only for this login, so that nothing somebody asked for goes out as somebody else.
     */
    async token(not?: string, of?: string | null): Promise<string | Refused> {
      const mine = login
      if (!mine) return { access: state.phase === 'starting' || state.phase === 'locked' ? 'unknown' : 'login' }
      if (of && mine.id !== of && !replaced.has(of)) return { access: 'login' }
      if (mine.access !== not && mine.expiresAt - now() > EARLY_MS) return mine.access
      const result = await renew(mine)
      // Also when that happened while the new token was being kept
      if (login?.id !== mine.id && 'refresh' in result) return { access: 'login' }
      return 'refresh' in result ? result.access : result
    },

    /** After signing in, with what Auth answered. `apple`: who it is for Apple. */
    async begin(body: unknown, apple?: string) {
      const next = { ...toLogin(body, now()), ...(apple && { apple }) }
      // Before anybody else uses this phone, so that whoever was here before gets nothing more: also waits for a token
      // of theirs that is on its way. Without an answer it goes on after the limits, and the server is told later.
      await finishLeaving()
      await keep(next)
      replaced.clear()
      login = next
      set('signedIn', next.user)
    },

    /**
     * Linking another way to sign in gives a new login of the same person, and it takes
     * the place of `of`, which is signed out. Otherwise the new one is signed out:
     * `gone`: `of` is not the login any more (signed out, or somebody else came).
     * `other`: Auth answered with somebody else, so nothing was linked.
     */
    async replace(of: string, body: unknown): Promise<'linked' | 'gone' | 'other'> {
      // Who came in with Apple still did
      const next = { ...toLogin(body, now()), ...(login?.id === of && login.apple && { apple: login.apple }) }
      const other = login?.id === of && login.user !== next.user
      const fits = () => login?.id === of && login.user === next.user
      let unused = next
      if (fits()) {
        const stored = await keep(next).then(() => true, () => false)
        // Not stored: the old one goes on, or nobody would be signed in after the app was closed
        if (stored && login && fits()) {
          unused = login
          replaced.add(of)
          login = next
          set('signedIn', next.user)
        } else if (stored) await drop(next.id).catch(() => {})
      }
      leaving = [...leaving, unused]
      await keepLeaving()
      void finishLeaving()
      if (login?.id !== of && login?.id !== next.id) return 'gone'
      // Also when it could not be stored: Auth has linked it all the same
      return other ? 'other' : 'linked'
    },

    /** Always ends with nobody signed in here, also without a connection. */
    async signOut() {
      const old = login
      login = null
      if (old) {
        leaving = [...leaving, old]
        await keepLeaving()
        await drop(old.id).catch(() => {})
      }
      set('signedOut', null)
      await finishLeaving()
    },
    finishLeaving,
  }
}
export type Session = ReturnType<typeof createSession>
