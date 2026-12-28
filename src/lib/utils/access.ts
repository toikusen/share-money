/** `login`: nobody is signed in any more. `denied`: that, or signed in without the right; the route finds out. `unknown`: it could not. */
export type AccessError = { error: string; access: 'login' | 'denied' | 'unknown' }

export const SIGN_IN = '登入已經失效，這次沒有存。請重新登入。'
export const NOT_ALLOWED = '你沒有權限做這件事，這次沒有存。請重新整理看看。'

export const NO_ANSWER = '現在連不上，沒有存。請稍後再試一次。'

/** Errors about who is asking, whatever was asked; null for all others. */
export function accessError({ code = '' }: { code?: string }): AccessError | null {
  if (/^PGRST3\d\d$/.test(code)) return { error: SIGN_IN, access: 'login' }
  return code === '42501' ? { error: NOT_ALLOWED, access: 'denied' } : null
}

/** A login that cannot be renewed any more; Auth answers these with a 400. */
const ENDED = new Set(['refresh_token_not_found', 'refresh_token_already_used', 'session_expired', 'session_not_found'])

/** Whether Auth said that nobody is signed in, instead of not answering (a 500, a 429, no connection). */
export function isSignedOut(error: { name?: string; status?: number; code?: string } | null): boolean {
  if (!error) return true
  return error.name === 'AuthSessionMissingError' || error.status === 401 || error.status === 403 || ENDED.has(error.code ?? '')
}
