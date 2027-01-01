import { invite } from './invite'

const KEPT = 'deletion'
/** `sent`: nobody knows whether the account still exists. `done`: it does not. */
type State = 'sent' | 'done'

/** Whether somebody asked on this phone to delete their account. Counts until the next sign-in. */
export const deletion = {
  get: () => localStorage.getItem(KEPT) as State | null,
  set: (state: State | null) => { if (state) localStorage.setItem(KEPT, state); else localStorage.removeItem(KEPT) },
}

/** Forms that were sent without an answer, and the last invite: all that is kept of somebody next to the login. */
export function forgetWhatWasTyped() {
  for (const key of Object.keys(localStorage)) if (key.startsWith('sent:')) localStorage.removeItem(key)
  invite.drop()
}
