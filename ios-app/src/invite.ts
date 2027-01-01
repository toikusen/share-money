const KEPT = 'invite'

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

/** What was pasted stays until it worked, also when the login ends by itself. Whoever signs out takes it along. */
export const invite = {
  get: () => localStorage.getItem(KEPT) ?? '',
  keep: (text: string) => localStorage.setItem(KEPT, text),
  drop: () => localStorage.removeItem(KEPT),
  /** `path` worked after its page was left. Another link that was pasted since stays. */
  used(path: string) {
    if (inviteIn(invite.get(), __SITE__) === path) invite.drop()
    listeners.forEach(listener => listener(path))
  },
  onUsed(listener: (path: string) => void) {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  },
}
