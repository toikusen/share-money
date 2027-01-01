const KEPT = 'invite'
/** The id of whoever was signed in when it came; empty = nobody was */
const OWNER = 'invite-of'

/** The screen that an invite leads to, out of whatever was pasted; null = no link of `site` in it. */
export function inviteIn(text: string, site: string): string | null {
  for (const link of text.match(/https?:\/\/\S+/gi) ?? []) {
    let url: URL
    try { url = new URL(link) } catch { continue }
    const [, kind, token] = (url.origin === site && /^\/(join|claim)\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?![\w-])/i.exec(url.pathname)) || []
    if (kind) return `/${kind}/${token}`
  }
  return null
}

const listeners = new Set<(path: string) => void>()
const keepers = new Set<(before: string, text: string) => void>()

/**
 * What was pasted or tapped stays until it worked, also when the login ends by
 * itself and when the app is closed, but never for somebody else. Whoever signs
 * out takes it along.
 */
export const invite = {
  get: () => localStorage.getItem(KEPT) ?? '',
  /** `user`: who is signed in, or whose login has just ended; null = nobody */
  keep(text: string, user: string | null) {
    const before = invite.get()
    // Storing may fail halfway, and then the one from before may not get another owner.
    invite.drop()
    localStorage.setItem(OWNER, user ?? '')
    localStorage.setItem(KEPT, text)
    keepers.forEach(keeper => keeper(before, text))
  },
  drop() {
    localStorage.removeItem(KEPT)
    localStorage.removeItem(OWNER)
  },
  /** `user` has signed in: theirs from now on when nobody had been, gone when it is somebody else's or nobody knows whose. */
  claim(user: string) {
    const owner = localStorage.getItem(OWNER)
    if (owner === '') localStorage.setItem(OWNER, user)
    else if (owner !== user) invite.drop()
  },
  /** `path` worked after its page was left. Another link that was pasted since stays. */
  used(path: string) {
    if (inviteIn(invite.get(), __SITE__) === path) invite.drop()
    listeners.forEach(listener => listener(path))
  },
  /** `before`: what was kept until then */
  onKept(keeper: (before: string, text: string) => void) {
    keepers.add(keeper)
    return () => { keepers.delete(keeper) }
  },
  onUsed(listener: (path: string) => void) {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  },
}
export type Invite = typeof invite
