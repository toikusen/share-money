import { getCloudflareContext } from '@opennextjs/cloudflare'
import { after } from 'next/server'

/** Cloudflare ends a Worker about 30 s after its answer. */
const LIMIT_MS = 28_000

/**
 * Starts `task` now, without the answer to the user waiting for it, and tells it
 * when that was. Never throws: whatever the task follows is already saved.
 *
 * On Cloudflare the request's own waitUntil keeps the Worker alive. Not `after`
 * there: OpenNext hands it whichever waitUntil the latest request brought.
 */
export function inBackground(task: (startedAt: number) => Promise<void>): void {
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error('Took too long')), LIMIT_MS) })
  const work = Promise.race([task(Date.now()), limit])
    .catch(err => console.error('Background task failed', err))
    .finally(() => clearTimeout(timer))
  try {
    keepAlive(work)
  } catch (err) {
    console.error('Could not keep the request alive for a background task', err)
  }
}

function keepAlive(work: Promise<void>): void {
  let ctx
  try { ({ ctx } = getCloudflareContext()) } catch { /* next start, next dev */ }
  if (ctx) ctx.waitUntil(work)
  else after(work)
}
