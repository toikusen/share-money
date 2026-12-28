import { buildPushPayload } from '@block65/webcrypto-web-push'
import { createAdminClient } from '@/lib/supabase/admin'
import type { Notice, NotificationPayload } from '@/lib/notify'

const vapid = () => ({
  subject: process.env.VAPID_SUBJECT!,
  publicKey: process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY!,
  privateKey: process.env.VAPID_PRIVATE_KEY!,
})

/** Seconds the push service keeps a notice for a device that is offline. */
const TTL = 3 * 24 * 60 * 60

/** Workers let a request wait for six connections at a time. */
const AT_ONCE = 6
const DEVICE_TIMEOUT_MS = 10_000
/** After the background work began. The last device then ends at 25 s, before that work is cut off. */
const LAST_START_MS = 15_000
/**
 * A Worker on the free plan may make 50 connections per request, the database
 * included. Saving, the lookups and forgetting dead devices take about 10.
 */
const MAX_DEVICES = 35

/** The same notice for several people, see sendNotices. */
export function sendPushToUsers(userIds: string[], payload: NotificationPayload, startedAt: number): Promise<void> {
  return sendNotices(userIds.map(to => ({ to, payload })), startedAt)
}

/** Everybody's first device, then everybody's second, and so on. */
function takingTurns<T extends { user_id: string }>(devices: T[]): T[] {
  const seen = new Map<string, number>()
  return devices
    .map(device => {
      const turn = seen.get(device.user_id) ?? 0
      seen.set(device.user_id, turn + 1)
      return { device, turn }
    })
    .sort((a, b) => a.turn - b.turn)
    .map(({ device }) => device)
}

/**
 * Best-effort fan-out, one notice per person. Reads recipients' subscriptions via
 * service role, sends each, and prunes subscriptions the push service reports as
 * gone (404/410). NEVER throws. What does not fit in the time (`startedAt`: when
 * the background work began) or the connections is given up and counted in the log.
 */
export async function sendNotices(notices: Notice[], startedAt: number): Promise<void> {
  try {
    if (notices.length === 0) return
    const payloads = new Map(notices.map(n => [n.to, n.payload]))
    const admin = createAdminClient()
    const { data: subs, error } = await admin
      .from('push_subscriptions')
      .select('id, user_id, endpoint, p256dh, auth')
      .in('user_id', [...payloads.keys()])
      .order('created_at', { ascending: false })
    if (error || !subs?.length) return

    const gone: string[] = []
    const send = async (sub: typeof subs[number]) => {
      try {
        // data accepts Jsonifiable — pass the object directly (not JSON.stringify)
        const message = { data: payloads.get(sub.user_id)!, options: { ttl: TTL } }
        // PushSubscription requires expirationTime per the library's type definition
        const subscription = {
          endpoint: sub.endpoint,
          expirationTime: null,
          keys: { p256dh: sub.p256dh, auth: sub.auth },
        }
        const req = await buildPushPayload(message, subscription, vapid())
        // Cast: lib returns Uint8Array<ArrayBufferLike> body; DOM types expect plain
        // Uint8Array but both are valid BodyInit at runtime (CF Workers + browsers).
        const res = await fetch(sub.endpoint, { ...req as RequestInit, signal: AbortSignal.timeout(DEVICE_TIMEOUT_MS) })
        if (res.status === 404 || res.status === 410) gone.push(sub.id)
        // An unread answer keeps its connection
        await res.body?.cancel()
      } catch (err) {
        // Not the address: whoever has it can reach that device
        console.error('push send failed', { subscription: sub.id, reason: err instanceof Error ? err.name : 'unknown' })
      }
    }

    const queue = takingTurns(subs).slice(0, MAX_DEVICES)
    const overLimit = subs.length - queue.length
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      while (queue.length > 0 && Date.now() - startedAt < LAST_START_MS) await send(queue.shift()!)
    }))
    if (queue.length > 0 || overLimit > 0) console.warn('Push notices given up', { outOfTime: queue.length, overLimit })
    if (gone.length > 0) await admin.from('push_subscriptions').delete().in('id', gone)
  } catch (err) {
    console.error('sendNotices failed', err)
  }
}
