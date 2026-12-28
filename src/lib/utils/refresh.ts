import { appUpdate, type VersionCheck } from '@/lib/app-update'

/** After these the page waits for the user, the connection or the next return. */
const RETRY_AFTER_MS = [2_000, 5_000, 15_000, 30_000, 60_000]
/** A phone often needs a second to reconnect; only say something when it takes longer. */
const SAY_SO_AFTER_MS = 4_000

/**
 * How old the data on the page is: `stale` may be refreshed any moment;
 * `outdated` missed a refresh and then a new version came out, so only loading
 * the page again helps.
 */
export type DataState = 'fresh' | 'stale' | 'outdated'

type Timer = ReturnType<typeof setTimeout>

/**
 * Refreshes the page data only when that cannot reload the page. Without a
 * connection, or once a new version is deployed, router.refresh() falls back to
 * loading the whole page. When the version cannot be read the refresh is owed:
 * it is retried, and after a few seconds the page says it may be out of date.
 * It stays owed when the answer then is a new version.
 */
export function createPageRefresh(check: () => Promise<VersionCheck>) {
  const listeners = new Set<() => void>()
  /** Any number of requests is paid with one refresh. */
  let owed: (() => void) | null = null
  /** An owed refresh was put off at least once */
  let missed = false
  let state: DataState = 'fresh'
  let watching = false
  let retries = 0
  let retryTimer: Timer | null = null
  let sayTimer: Timer | null = null

  const mayWait = () => watching && document.visibilityState !== 'hidden'

  function setState(next: DataState) {
    if (state === next) return
    state = next
    listeners.forEach(listener => listener())
  }

  function stopTimers() {
    if (retryTimer) clearTimeout(retryTimer)
    if (sayTimer) clearTimeout(sayTimer)
    retryTimer = sayTimer = null
  }

  async function pay(): Promise<VersionCheck> {
    if (retryTimer) clearTimeout(retryTimer)
    retryTimer = null
    if (!sayTimer && state === 'fresh' && mayWait()) {
      sayTimer = setTimeout(() => { sayTimer = null; setState('stale') }, SAY_SO_AFTER_MS)
    }
    const result = await check()
    if (!owed) return result // paid by another check meanwhile
    if (result === 'unknown') {
      missed = true
      if (state !== 'outdated' && !retryTimer && mayWait() && retries < RETRY_AFTER_MS.length) {
        retryTimer = setTimeout(() => void pay(), RETRY_AFTER_MS[retries++])
      }
      return result
    }
    retries = 0
    stopTimers()
    if (result === 'new' && (missed || state !== 'fresh')) {
      setState('outdated')
      return result
    }
    // With nothing missed before, the offer of the new version is enough.
    const refresh = owed
    owed = null
    missed = false
    setState('fresh')
    if (result === 'same') refresh()
    return result
  }

  /** Something suggests that it may work now: start over with the retries. */
  async function retry(): Promise<VersionCheck | null> {
    if (!owed) return null
    retries = 0
    return pay()
  }

  return {
    async request(refresh: () => void): Promise<void> {
      owed = refresh
      // A retry is on its way and pays for this one too.
      if (!retryTimer) await pay()
    },
    retry,
    /** Retries when the app comes back or reconnects, and rests while it is hidden. */
    watch() {
      const onVisibility = () => {
        if (document.visibilityState === 'hidden') stopTimers()
        else void retry()
      }
      const onRetry = () => void retry()
      watching = true
      document.addEventListener('visibilitychange', onVisibility)
      window.addEventListener('online', onRetry)
      window.addEventListener('pageshow', onRetry)
      window.addEventListener('pagehide', stopTimers)
      return () => {
        watching = false
        stopTimers()
        document.removeEventListener('visibilitychange', onVisibility)
        window.removeEventListener('online', onRetry)
        window.removeEventListener('pageshow', onRetry)
        window.removeEventListener('pagehide', stopTimers)
      }
    },
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

export const pageRefresh = createPageRefresh(appUpdate.check)

/**
 * Use this for every refresh the user did not just ask for by saving
 * something: a plain router.refresh() can throw away whatever is being typed,
 * and an error message with it. Pass a plain router.refresh: inside a dialog's
 * own transition it would look busy again.
 */
export const refreshInPlace = (refresh: () => void): Promise<void> => pageRefresh.request(refresh)
