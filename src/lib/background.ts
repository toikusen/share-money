import { getCloudflareContext } from '@opennextjs/cloudflare'
import { after } from 'next/server'

/**
 * Starts `task` now, without the answer to the user waiting for it. Never
 * throws: whatever the task follows is already saved.
 *
 * On Cloudflare the request's own waitUntil keeps the Worker alive. Not `after`
 * there: OpenNext hands it whichever waitUntil the latest request brought.
 */
export function inBackground(task: () => Promise<void>): void {
  const work = task().catch(err => console.error('Background task failed', err))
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
