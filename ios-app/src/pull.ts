type Deps = {
  /** Reads the page again. It says itself when that did not work. */
  read: () => Promise<unknown>
  /** Nobody is signed in, or a window covers the page */
  mayPull: () => boolean
  /** Puts away what turns while it is read */
  done: () => unknown
}

/** One read takes at most 15 seconds (app-update.ts), but may wait for one that was asked for after it. */
const LIMIT_MS = 20_000

/** The page was pulled down (UIRefreshControl). Whatever comes of it, what turns is put away. */
export function createPull({ read, mayPull, done }: Deps) {
  let reading = false
  return async function pulled(): Promise<void> {
    // Pulled again meanwhile: the read that is on its way ends this one too.
    if (reading) return
    reading = true
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      if (mayPull()) await Promise.race([read(), new Promise(over => { timer = setTimeout(over, LIMIT_MS) })])
    } catch { /* said by the page */ } finally {
      clearTimeout(timer)
      reading = false
      done()
    }
  }
}
