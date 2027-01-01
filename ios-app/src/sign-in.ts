import { pageRefresh } from '@/lib/utils/refresh'
import { isSignedOut } from '@/lib/utils/access'
import { write } from '@/lib/write'
import { askAuth, session } from './boot'
import { deletion } from './deletion'
import { invite } from './invite'
import { native } from './native'
import { showLatest } from './stand-ins/app-update'

export type Provider = 'apple' | 'google'
export const PROVIDER = { apple: 'Apple', google: 'Google' }

const FAILED = '沒有登入成功，請稍後再試一次。'
const OFFLINE = '現在沒有網路，連上後再試一次。'
const LIMIT_MS = 15_000

/** Resolves to what went wrong, or null. `apple`: Apple's id for the person. `refused`: called when Auth has said no, so that it is certain that nobody was signed in. */
export async function signInWith(path: string, body: object, apple?: string, refused?: () => Promise<unknown>): Promise<string | null> {
  if (navigator.onLine === false) return OFFLINE
  try {
    const response = await askAuth(path, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(LIMIT_MS) })
    if (response.status === 400) { await refused?.(); return '登入資料不正確，請再試一次。' }
    if (!response.ok) return FAILED
    await session.begin(await response.json(), apple)
    return null
  } catch {
    return FAILED
  }
}

const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')

/** `code` and `name`: only from Apple, for the server (`finishApple`). `user`: Apple's id for the person. */
type Proof = { body: { provider: Provider; id_token: string; nonce: string }; code?: string; name?: string; user?: string }

/** Opens the window of Apple or Google. */
async function prove(provider: Provider): Promise<Proof | 'cancelled' | 'failed'> {
  // They put the hash into the token, and Auth compares it with the number itself:
  // a token stolen from another sign-in does not fit.
  const nonce = hex(crypto.getRandomValues(new Uint8Array(32)))
  const hash = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(nonce))))
  try {
    const { idToken, ...more } = await (provider === 'apple' ? native.signInWithApple({ nonce: hash }) : native.signInWithGoogle({ nonce: hash }))
    return { body: { provider, id_token: idToken, nonce }, ...more }
  } catch (error) {
    return (error as { code?: string }).code === 'CANCELLED' ? 'cancelled' : 'failed'
  }
}

/**
 * What the server still has to get after signing in with Apple or linking it. In the
 * Keychain before the login counts, so that closing the app in between does not lose it.
 * `code` empty: the server has noted that it could not be kept, and only signing in
 * with Apple again helps. `of`: our id of the person, once it is known.
 */
type Unsaved = { of: string | null; apple: string; code: string; name: string }
/** The newest one, with the others in `earlier`: several people may use this phone */
const UNSAVED = 'apple-unsaved'

/** null: the Keychain cannot be read now, which is not the same as nothing in it. */
async function readUnsaved(): Promise<Unsaved[] | null> {
  let value: string | undefined
  try { ({ value } = await native.read({ key: UNSAVED })) } catch { return null }
  if (!value) return []
  try {
    const { earlier = [], ...newest } = JSON.parse(value)
    return [newest, ...earlier]
  } catch { return [] }
}

let turn: Promise<unknown> = Promise.resolve()
/** Changes from while the Keychain could not be read. Writing then would wipe what is in there for others. */
let late: ((list: Unsaved[]) => Unsaved[])[] = []
/** One change after the other. Resolves to what there is now, as far as it is known, also when the Keychain did not take it. */
function change(how: (list: Unsaved[]) => Unsaved[]): Promise<Unsaved[]> {
  const done = turn.then(async () => {
    const before = await readUnsaved()
    late.push(how)
    const after = late.reduce((list, change) => change(list), before ?? [])
    if (!before) { console.error('What is kept for Apple cannot be read now'); return after }
    late = []
    if (JSON.stringify(after) === JSON.stringify(before)) return after
    const [newest, ...earlier] = after
    await (newest ? native.write({ key: UNSAVED, value: JSON.stringify({ ...newest, ...(earlier.length && { earlier }) }) }) : native.erase({ key: UNSAVED }))
      .catch(() => console.error('What Apple gave could not be kept'))
    return after
  })
  turn = done
  return done
}

/** Whether something is of this person. `apple`: Apple's id for them, when they came in with Apple. */
const ownedBy = (user: string | null, apple: string | null) => (one: Unsaved) => one.of ? one.of === user : !!apple && one.apple === apple
/** What is being linked right now. Before Auth has answered, the server would take it for somebody else's. */
let linking: Unsaved | null = null
const placeOf = (one: Unsaved, list: Unsaved[]) => list.findIndex(other => other.apple === one.apple && other.code === one.code)

/** `naming`: the name from Apple may still be on its way, so nobody is asked to type one. `unsaved`: deleting the account could not revoke Apple. */
let state = { naming: false, unsaved: false }
const listeners = new Set<() => void>()
function set(next: Partial<typeof state>) { state = { ...state, ...next }; listeners.forEach(listener => listener()) }
export const appleState = {
  get: () => state,
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
}

async function remember({ code, name, user }: Proof, of: string | null): Promise<Unsaved> {
  set({ naming: true })
  // An empty code makes the server note that there is one it does not have
  const unsaved: Unsaved = { of, apple: user ?? '', code: code || 'none', name: name ?? '' }
  if (of) linking = unsaved
  // Instead of an earlier try to sign in that came to nothing
  await change(list => [unsaved, ...list.filter(one => of || one.of || one.apple !== unsaved.apple)])
  return unsaved
}
/** Auth has refused it, so nothing came of it. Only this one: an earlier one may still be missing. */
const forgetTry = (unsaved: Unsaved) => change(list => { const at = placeOf(unsaved, list); return list.filter((_, i) => i !== at) })
/** The account is gone. What is kept for others on this phone stays. */
export function forgetApple(user: string | null) {
  const gone = ownedBy(user, session.getState().user === user ? session.apple() : null)
  return change(list => list.filter(one => !gone(one)))
}

async function sendApple() {
  const { user } = session.getState()
  if (!user || !session.id()) return set({ unsaved: false })
  const owned = ownedBy(user, session.apple())
  const mine = (one: Unsaved) => owned(one) && !(linking && placeOf(linking, [one]) === 0)
  // From here on it is theirs however they sign in
  let list = await change(list => list.map(one => mine(one) ? { ...one, of: user } : one))
  let named = false
  const settled = new Set<string>()
  for (const one of list.filter(mine)) {
    if (!one.code || settled.has(one.apple)) continue
    // Somebody else by now: they have their own turn
    if (session.getState().user !== user) return
    const reply = await write('saveAppleGrant', one.code, one.name || null)
    // Also without an answer: the account may have its name now, and the form has to start from that one.
    named ||= !('named' in reply) || reply.named
    if (!('kept' in reply) || reply.again) break
    settled.add(one.apple)
    // Only the newest of an Apple account counts, so this settles the earlier ones as well. A newer one has its own turn.
    list = await change(list => {
      const at = placeOf(one, list)
      if (at < 0) return list
      const rest = list.slice(at + 1).filter(other => !mine(other) || other.apple !== one.apple)
      return [...list.slice(0, at), ...(reply.kept || reply.foreign ? [] : [{ ...one, code: '', name: '' }]), ...rest]
    })
  }
  if (session.getState().user === user) set({ unsaved: list.some(mine) })
  if (named) await pageRefresh.request(showLatest)
}

let sending: Promise<void> = Promise.resolve()
/** After every login, and whenever it may work now. One after the other; without anything unsaved it asks nobody. */
export function finishApple(): Promise<void> {
  sending = sending.then(sendApple).catch(() => console.error('What Apple gave could not be sent')).finally(() => set({ naming: false }))
  return sending
}

/** Resolves to what went wrong, or null: signed in, or the person closed the window. */
export async function signInWithProvider(provider: Provider): Promise<string | null> {
  if (navigator.onLine === false) return OFFLINE
  const proof = await prove(provider)
  if (proof === 'cancelled') return null
  if (proof === 'failed') return FAILED
  const unsaved = provider === 'apple' ? await remember(proof, null) : null
  // Once signed in, main.tsx has the rest sent (finishApple)
  const trouble = await signInWith('/token?grant_type=id_token', proof.body, proof.user, async () => { if (unsaved) await forgetTry(unsaved) })
  if (trouble) set({ naming: false })
  return trouble
}

/** How the person can sign in, as Auth says; null = not known now. */
export async function waysToSignIn(): Promise<string[] | null> {
  try {
    const token = await session.token(undefined, session.id())
    if (typeof token !== 'string') return null
    const response = await askAuth('/user', { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(LIMIT_MS) })
    const { identities } = response.ok ? await response.json() : {} as { identities?: unknown }
    return Array.isArray(identities) ? identities.map(identity => String(identity?.provider)) : null
  } catch {
    return null
  }
}

/** `text`: what to say; null = nothing, they closed the window or are not here any more. */
export type Linked = { linked: boolean; text: string | null }

/** Lets the person who is signed in now also sign in with `provider`. */
export async function link(provider: Provider): Promise<Linked> {
  const no = (text: string | null): Linked => ({ linked: false, text })
  const mine = session.id()
  if (!mine) return no(null)
  if (navigator.onLine === false) return no(OFFLINE)
  const proof = await prove(provider)
  if (proof === 'cancelled') return no(null)
  const failed = `沒有連結 ${PROVIDER[provider]}，請稍後再試一次。`
  if (proof === 'failed') return no(failed)
  // Only to the account they pressed the button in
  const token = await session.token(undefined, mine)
  if (typeof token !== 'string') return no(token.access === 'login' ? null : `現在連不上，沒有連結 ${PROVIDER[provider]}。請稍後再試一次。`)
  const unsaved = provider === 'apple' ? await remember(proof, session.getState().user) : null
  const refused = async (text: string) => { if (unsaved) await forgetTry(unsaved); return no(text) }
  try {
    const response = await askAuth('/token?grant_type=id_token', {
      method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ ...proof.body, link_identity: true }), signal: AbortSignal.timeout(LIMIT_MS),
    }).finally(() => { linking = null })
    if (response.ok) {
      const became = await session.replace(mine, await response.json())
      if (became === 'other') return await refused(failed)
      return became === 'linked' ? { linked: true, text: null } : no(null)
    }
    const code = (await response.json().catch(() => null))?.error_code
    if (code === 'identity_already_exists') {
      // Perhaps with this very account, by a try whose answer was lost
      const ways = await waysToSignIn()
      if (ways?.includes(provider)) return { linked: true, text: null }
      const taken = `這個 ${PROVIDER[provider]} 帳號已經用在另一個 ShareMoney 帳號，所以沒有連結。兩個帳號的帳本不會合在一起。`
      // Not known whether it is theirs: the server will say (`foreign`)
      return ways ? await refused(taken) : no(taken)
    }
    // The login has ended elsewhere: asking for another token finds out
    if (isSignedOut({ status: response.status, code })) { void session.token(token, mine); return await refused(failed) }
    if (response.status < 500) return await refused(failed)
  } catch { /* Nobody knows, as with a 500 */ } finally { set({ naming: false }) }
  return no(`沒有收到回應，不確定有沒有連結 ${PROVIDER[provider]}。請看上面有沒有「已連結」，沒有的話再試一次。`)
}

/** Why nobody is signed in any more, for the next look at the sign-in page */
let stopped = false
export const stoppedUsingApple = () => stopped

/**
 * Signs out who came in with Apple and has stopped that in the settings of the
 * iPhone. Without a clear answer from Apple nothing changes.
 */
export async function checkApple(): Promise<void> {
  const user = session.apple(), mine = session.id()
  // Deleting the account revokes it too, and then its own answer counts: the account may still be there.
  if (!user || deletion.tried()) return
  const answer = await native.appleState({ user }).then(({ state }) => state, () => 'unknown')
  if ((answer !== 'revoked' && answer !== 'notFound') || session.id() !== mine || deletion.tried()) return
  stopped = true
  invite.drop()
  await session.signOut()
  stopped = false
}
