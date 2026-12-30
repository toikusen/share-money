/** How the page's version compares with the one being served; `unknown` when there is no usable answer. */
export type VersionCheck = 'same' | 'new' | 'unknown'

type VersionRequest = { startedAt: number; done: boolean; result: Promise<VersionCheck> }

const TIMEOUT_MS = 8_000
/** Coming back fires several events at once; they share one request. */
const SHARE_MS = 2_000
const CHECK_EVERY_MS = 60_000

/** A version is a short plain word. Anything else counts as no version at all. */
export function parseVersion(value: unknown): string | null {
  return typeof value === 'string' && /^[\w.-]{1,64}$/.test(value) ? value : null
}

/** The build this code belongs to. Null under `next dev`, which never offers an update. */
export const APP_VERSION = parseVersion(process.env.NEXT_PUBLIC_APP_VERSION)

/**
 * Compares the version this page was built as with the one being served, and
 * remembers whether to offer the update. It never reloads anything by itself.
 */
export function createAppUpdate(current: string | null, now: () => number = Date.now) {
  const listeners = new Set<() => void>()
  let available = false
  let dismissed = false
  let answeredAt = -Infinity
  let newest: VersionRequest | null = null

  function set(next: { available?: boolean; dismissed?: boolean }) {
    available = next.available ?? available
    dismissed = next.dismissed ?? dismissed
    listeners.forEach(listener => listener())
  }

  async function ask(): Promise<VersionCheck> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
    try {
      const response = await fetch('/version', { cache: 'no-store', credentials: 'omit', signal: controller.signal })
      if (!response.ok) return 'unknown'
      if (current === null) return 'same'
      const latest = parseVersion((await response.json())?.version)
      if (latest === null) return 'unknown'
      return latest === current ? 'same' : 'new'
    } catch {
      return 'unknown'
    } finally {
      clearTimeout(timer)
    }
  }

  function check(): Promise<VersionCheck> {
    if (newest && !newest.done && now() - newest.startedAt < SHARE_MS) return newest.result
    const request: VersionRequest = { startedAt: now(), done: false, result: ask().then(answer => {
      request.done = true
      // A newer request knows better than this one.
      if (newest && newest !== request) return newest.result
      // iOS can freeze the app in the middle of a request, then hand over an
      // answer from hours ago.
      if (answer === 'unknown' || now() - request.startedAt > TIMEOUT_MS) return 'unknown'
      answeredAt = now()
      set({ available: answer === 'new' })
      return answer
    }) }
    newest = request
    return request.result
  }

  return {
    check,
    /** Checks unless there was an answer within the last minute. A failed check does not count as one. */
    checkIfDue() {
      if (now() - answeredAt >= CHECK_EVERY_MS) void check()
    },
    dismiss: () => set({ dismissed: true }),
    remind: () => set({ dismissed: false }),
    /** Whether to show the offer */
    isOffered: () => available && !dismissed,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

export const appUpdate = createAppUpdate(APP_VERSION)

/**
 * /version can answer while the page cannot (the database is down, say), and an
 * answer that is no page data makes router.refresh() load the whole page.
 */
export async function pageAnswers(): Promise<boolean> {
  try {
    const response = await fetch(window.location.pathname + window.location.search, { headers: { RSC: '1' }, cache: 'no-store', signal: AbortSignal.timeout(8_000) })
    void response.body?.cancel()
    return response.ok && (response.headers.get('content-type') ?? '').startsWith('text/x-component')
  } catch {
    return false
  }
}
