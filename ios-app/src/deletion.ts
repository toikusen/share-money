import { invite } from './invite'

const KEPT = 'deletion'
const TRIED = 'deletion-tried'
/** `sent`: nobody knows whether the account still exists. `done`: it does not. `appleLeft`: the same, and they have to remove the app from their Apple account. */
type State = 'sent' | 'done' | 'appleLeft'

/** Whether somebody asked on this phone to delete their account. Counts until the next sign-in. */
export const deletion = {
  get: () => localStorage.getItem(KEPT) as State | null,
  set: (state: State | null) => { if (state) localStorage.setItem(KEPT, state); else localStorage.removeItem(KEPT) },
  /** This login has asked for it, whatever came of it. Until it ends, Apple's authorization being gone is our own doing. */
  tried: () => localStorage.getItem(TRIED) !== null,
  setTried: (tried: boolean) => { if (tried) localStorage.setItem(TRIED, '1'); else localStorage.removeItem(TRIED) },
}

/** Forms that were sent without an answer, and the last invite: all that is kept of somebody next to the login. */
export function forgetWhatWasTyped() {
  for (const key of Object.keys(localStorage)) if (key.startsWith('sent:')) localStorage.removeItem(key)
  invite.drop()
}
