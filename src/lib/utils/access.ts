/** `login`: nobody is signed in any more. `denied`: that, or signed in without the right; the route finds out. */
export type AccessError = { error: string; access: 'login' | 'denied' }

export const SIGN_IN = '登入已經失效，這次沒有存。請重新登入。'
export const NOT_ALLOWED = '你沒有權限做這件事，這次沒有存。請重新整理看看。'

/** Errors about who is asking, whatever was asked; null for all others. */
export function accessError({ code = '' }: { code?: string }): AccessError | null {
  if (/^PGRST3\d\d$/.test(code)) return { error: SIGN_IN, access: 'login' }
  return code === '42501' ? { error: NOT_ALLOWED, access: 'denied' } : null
}
