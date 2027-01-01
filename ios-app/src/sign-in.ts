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

/** Resolves to what went wrong, or null. `apple`: Apple's id for the person. */
export async function signInWith(path: string, body: object, apple?: string): Promise<string | null> {
  if (navigator.onLine === false) return OFFLINE
  try {
    const response = await askAuth(path, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(LIMIT_MS) })
    if (!response.ok) return response.status === 400 ? '登入資料不正確，請再試一次。' : FAILED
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
 * with Apple again helps. `of`: our id of the person, when it was known by then.
 */
type Unsaved = { of: string | null; apple: string; code: string; name: string }
const UNSAVED = 'apple-unsaved'

/** `naming`: the name from Apple may still be on its way, so nobody is asked to type one. `unsaved`: deleting the account could not revoke Apple. */
let state = { naming: false, unsaved: false }
const listeners = new Set<() => void>()
function set(next: Partial<typeof state>) { state = { ...state, ...next }; listeners.forEach(listener => listener()) }
export const appleState = {
  get: () => state,
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
}

async function remember({ code, name, user }: Proof, of: string | null) {
  set({ naming: true })
  // An empty code makes the server note that there is one it does not have
  const unsaved: Unsaved = { of, apple: user ?? '', code: code || 'none', name: name ?? '' }
  await native.write({ key: UNSAVED, value: JSON.stringify(unsaved) }).catch(() => console.error('What Apple gave could not be kept'))
}
/** The account is gone. */
export const forgetApple = () => native.erase({ key: UNSAVED }).catch(() => {})

async function sendApple() {
  const { value } = await native.read({ key: UNSAVED }).catch(() => ({ value: undefined }))
  const unsaved: Unsaved | null = value ? JSON.parse(value) : null
  const { user } = session.getState()
  if (!unsaved || !session.id() || (unsaved.of ? unsaved.of !== user : unsaved.apple !== session.apple())) return set({ unsaved: false })
  if (!unsaved.code) return set({ unsaved: true })
  const reply = await write('saveAppleGrant', unsaved.code, unsaved.name || null)
  const now = await native.read({ key: UNSAVED }).catch(() => ({ value: undefined }))
  // Signed in with Apple once more meanwhile: that one has its own turn
  if (now.value === value && 'kept' in reply && !reply.again) {
    if (reply.kept) await forgetApple()
    else await native.write({ key: UNSAVED, value: JSON.stringify({ ...unsaved, of: user, code: '', name: '' }) }).catch(() => {})
  }
  if (session.getState().user === user) set({ unsaved: !('kept' in reply && reply.kept) })
  // Also without an answer: the account may have its name now, and the form has to start from that one.
  if (!('named' in reply) || reply.named) await pageRefresh.request(showLatest)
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
  if (provider === 'apple') await remember(proof, null)
  // Once signed in, main.tsx has the rest sent (finishApple)
  const trouble = await signInWith('/token?grant_type=id_token', proof.body, proof.user)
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
  if (provider === 'apple') await remember(proof, session.getState().user)
  try {
    const response = await askAuth('/token?grant_type=id_token', {
      method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ ...proof.body, link_identity: true }), signal: AbortSignal.timeout(LIMIT_MS),
    })
    if (response.ok) {
      const became = await session.replace(mine, await response.json())
      return became === 'linked' ? { linked: true, text: null } : no(became === 'other' ? failed : null)
    }
    const code = (await response.json().catch(() => null))?.error_code
    if (code === 'identity_already_exists') {
      // Perhaps with this very account, by a try whose answer was lost
      if ((await waysToSignIn())?.includes(provider)) return { linked: true, text: null }
      return no(`這個 ${PROVIDER[provider]} 帳號已經用在另一個 ShareMoney 帳號，所以沒有連結。兩個帳號的帳本不會合在一起。`)
    }
    // The login has ended elsewhere: asking for another token finds out
    if (isSignedOut({ status: response.status, code })) { void session.token(token, mine); return no(failed) }
    if (response.status < 500) return no(failed)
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
