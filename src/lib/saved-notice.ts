const KEY = 'saved-before-reload'
/** An old note says nothing about what the user just did. */
const RECENT_MS = 5 * 60_000

/** Carries 「已經記到了」 over a reload. */
export function rememberSaved() {
  try { sessionStorage.setItem(KEY, String(Date.now())) } catch { /* the list still shows it */ }
}

/** Whether something was saved right before this page was loaded; answers once. */
export function takeSaved(): boolean {
  try {
    const at = Number(sessionStorage.getItem(KEY))
    sessionStorage.removeItem(KEY)
    return at > 0 && Date.now() - at < RECENT_MS
  } catch { return false }
}
