const PREFIX = 'link-asked:'
/** Where storage is refused, at least until the page is loaded again */
const memory = new Set<string>()
const keyOf = (user: string, member: string) => `${PREFIX}${user}:${member}`

/**
 * For which members somebody asked for a claim link without seeing the answer.
 * There may be a new link by now, which ended the one before, so this has to
 * outlive the page (TripMembers.tsx). Each member on their own.
 */
export const linkAsked = {
  has(user: string, member: string): boolean {
    const key = keyOf(user, member)
    try { return memory.has(key) || sessionStorage.getItem(key) !== null } catch { return memory.has(key) }
  },
  add(user: string, member: string) {
    memory.add(keyOf(user, member))
    try { sessionStorage.setItem(keyOf(user, member), '1') } catch { /* in memory */ }
  },
  drop(user: string, member: string) {
    memory.delete(keyOf(user, member))
    try { sessionStorage.removeItem(keyOf(user, member)) } catch { /* in memory */ }
  },
  /** Somebody else signs in */
  forgetAll() {
    memory.clear()
    try { for (const key of Object.keys(sessionStorage)) if (key.startsWith(PREFIX)) sessionStorage.removeItem(key) } catch { /* in memory */ }
  },
}
