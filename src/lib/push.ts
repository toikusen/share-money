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

/** Workers let a request wait for six connections at a time, and live about 30 s after the answer. */
const AT_ONCE = 6
const DEVICE_TIMEOUT_MS = 10_000
const LAST_START_MS = 15_000

/** The same notice for several people, see sendNotices. */
export function sendPushToUsers(userIds: string[], payload: NotificationPayload): Promise<void> {
  return sendNotices(userIds.map(to => ({ to, payload })))
}

/**
 * Best-effort fan-out, one notice per person. Reads recipients' subscriptions via
 * service role, sends each, and prunes subscriptions the push service reports as
 * gone (404/410). NEVER throws, and stops after about 25 seconds.
 */
export async function sendNotices(notices: Notice[]): Promise<void> {
  try {
    if (notices.length === 0) return
    const payloads = new Map(notices.map(n => [n.to, n.payload]))
    const admin = createAdminClient()
    const { data: subs, error } = await admin
      .from('push_subscriptions')
      .select('user_id, endpoint, p256dh, auth')
      .in('user_id', [...payloads.keys()])
    if (error || !subs?.length) return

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
        // An unread answer keeps its connection
        await res.body?.cancel()
        if (res.status === 404 || res.status === 410) {
          await admin.from('push_subscriptions').delete().eq('endpoint', sub.endpoint)
        }
      } catch (err) {
        console.error('push send failed', { endpoint: sub.endpoint, err })
      }
    }

    const queue = [...subs]
    const lastStart = Date.now() + LAST_START_MS
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (let sub = queue.shift(); sub && Date.now() < lastStart; sub = queue.shift()) await send(sub)
    }))
  } catch (err) {
    console.error('sendNotices failed', err)
  }
}
