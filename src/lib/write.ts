import type { Writes } from '@/app/api/write/route'
import { siteFetch } from '@/lib/site-fetch'
import { UNSURE } from '@/lib/utils/rpc-outcome'

/** `unsure`: it may have been saved all the same, so never call it a failure. */
export type Trouble = { error: string; unsure?: boolean }

/**
 * How long to wait. Saving takes one to three seconds, and a phone on a weak
 * connection may need ten more; after 20 people give up and press again.
 */
export const GIVE_UP_AFTER_MS = 20_000

const NOT_SENT = '現在沒有網路，沒有送出。連上網路後可以再試一次。'
const TOO_SLOW = `等太久沒有回應，${UNSURE}`
const TOO_LARGE = '內容太大，沒有送出。請縮短文字，或換一張小一點的照片。'
const OTHER_VERSION = '網站剛剛更新，沒有送出。請重新整理後再試一次。'

/** These change nothing, so nothing is lost when a reload cuts them off. */
const READS: (keyof Writes)[] = ['wasRecorded', 'previewMemberMerge', 'originalText']
/** The iPhone app sends these by itself; nobody waits to see what comes of them. Every other one counts as pressed. */
const BY_ITSELF: (keyof Writes)[] = ['saveDevice', 'saveAppleGrant']
/** How many are still waiting for their answer */
let onTheWay = 0
/** How many of those somebody pressed a button for */
let pressed = 0
let anyTrouble = false

/** Whether a write that somebody pressed a button for is still waiting for its answer */
export const isWriting = () => pressed > 0

/**
 * Whether loading the page again would cut off a write that is still waiting for
 * its answer, or wipe the error of one that was under way at the same time.
 */
export const mayInterrupt = () => onTheWay > 0 || anyTrouble

/** Sends one write (see `send`) and counts it until its answer is here. */
export async function write<Name extends keyof Writes>(name: Name, ...args: Parameters<Writes[Name]>): Promise<Awaited<ReturnType<Writes[Name]>> | Trouble> {
  if (READS.includes(name)) return send(name, ...args)
  const counts = BY_ITSELF.includes(name) ? 0 : 1
  if (onTheWay++ === 0) anyTrouble = false
  pressed += counts
  let fine = false
  try {
    const reply = await send(name, ...args)
    fine = !isTrouble(reply)
    return reply
  } finally {
    onTheWay--
    pressed -= counts
    if (!fine) anyTrouble = true
  }
}

/**
 * Sends one write and always comes back with an answer: what the server said, or
 * what to tell the user. Never throws and never repeats a request by itself.
 */
async function send<Name extends keyof Writes>(
  name: Name, ...args: Parameters<Writes[Name]>
): Promise<Awaited<ReturnType<Writes[Name]>> | Trouble> {
  if (navigator.onLine === false) return { error: NOT_SENT }

  const body = new FormData()
  const last: unknown = args.at(-1)
  const form = last instanceof FormData ? last : null
  form?.forEach((value, key) => body.append(key, value))
  if (form) body.set('$form', '1')
  body.set('$name', name)
  body.set('$args', JSON.stringify(form ? args.slice(0, -1) : args))

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), GIVE_UP_AFTER_MS)
  try {
    const response = await siteFetch('/api/write', { method: 'POST', headers: { 'x-write': '1' }, body, cache: 'no-store', signal: controller.signal })
    if (response.status === 404) return { error: OTHER_VERSION }
    if (response.status === 413) return { error: TOO_LARGE }
    const reply = response.ok ? await response.json() : null
    if (reply?.result && typeof reply.result === 'object') return reply.result
    return { error: UNSURE, unsure: true }
  } catch {
    return { error: controller.signal.aborted ? TOO_SLOW : UNSURE, unsure: true }
  } finally {
    clearTimeout(timer)
  }
}

export const isTrouble = (reply: object): reply is Trouble => 'error' in reply && typeof reply.error === 'string'
