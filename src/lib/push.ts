import { buildPushPayload } from '@block65/webcrypto-web-push'
import { createAdminClient } from '@/lib/supabase/admin'
import { DATABASE_TIMEOUT_MS, readOutbox } from '@/lib/apns'
import { askApple } from '@/lib/apns-request'
import { appMessage, type Notice, type NotificationPayload } from '@/lib/notify'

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
 * Browsers and phones together. A Worker on the free plan may make 50 connections
 * per request, the database included. 7 of them are made here: 3 lookups, 2 provider
 * tokens, 2 to forget dead devices. Before that at most 9, for a merge: who asks (2),
 * what they hide (2), the ledger (up to 3 times), the merge, the members. Most take 2 to 5.
 */
const MAX_DEVICES = 34

/** The same notice for several people, see sendNotices. */
export function sendPushToUsers(userIds: string[], payload: NotificationPayload, startedAt: number): Promise<void> {
  return sendNotices(userIds.map(to => ({ to, payload })), startedAt)
}

type Admin = ReturnType<typeof createAdminClient>
type Payloads = Map<string, NotificationPayload>
type Device = { user_id: string; send: () => Promise<void> }
/** Everybody's browsers, or everybody's phones, newest first; `forget` removes those that turned out to be gone. */
type Devices = { list: Device[]; forget: () => Promise<void> }
const NO_DEVICES: Devices = { list: [], forget: async () => {} }

/**
 * Whose notices must not show names or what people typed: who blocked somebody, or
 * still hides something they reported (who_hides, 0040). Everybody when that cannot be told.
 */
async function whoHides(admin: Admin, userIds: string[]): Promise<Set<string>> {
  try {
    const { data, error } = await admin.rpc('who_hides', { p_user_ids: userIds }).abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error || !Array.isArray(data) || !data.every(id => typeof id === 'string')) throw new Error(error?.code || 'odd answer')
    return new Set(data)
  } catch (err) {
    console.error('Cannot tell who hides anything, so everybody gets the fixed text', err instanceof Error ? err.message : 'unknown')
    return new Set(userIds)
  }
}

async function browsers(admin: Admin, payloads: Payloads): Promise<Devices> {
  const userIds = [...payloads.keys()]
  const [{ data: subs, error }, hiding] = await Promise.all([
    admin
      .from('push_subscriptions')
      .select('id, user_id, endpoint, p256dh, auth')
      .in('user_id', userIds)
      .order('created_at', { ascending: false }),
    whoHides(admin, userIds),
  ])
  if (error || !subs?.length) return NO_DEVICES

  const gone: string[] = []
  const send = async (sub: typeof subs[number]) => {
    try {
      // data accepts Jsonifiable — pass the object directly (not JSON.stringify)
      const payload = payloads.get(sub.user_id)!
      const message = { data: hiding.has(sub.user_id) ? appMessage(payload) : payload, options: { ttl: TTL } }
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
  return {
    list: subs.map(sub => ({ user_id: sub.user_id, send: () => send(sub) })),
    forget: async () => { if (gone.length > 0) await admin.from('push_subscriptions').delete().in('id', gone) },
  }
}

async function phones(admin: Admin, payloads: Payloads): Promise<Devices> {
  const outbox = await readOutbox(admin, [...payloads.keys()])

  const gone: string[] = []
  const send = async ({ device, ...sender }: typeof outbox[number]) => {
    try {
      const answer = await askApple(device, appMessage(payloads.get(device.user_id)!), sender, TTL, AbortSignal.timeout(DEVICE_TIMEOUT_MS))
      if (answer.status === 'gone') gone.push(device.id)
      if (answer.status === 'refused') console.error('Apple refused a notice', { device: device.id, code: answer.code, reason: answer.reason })
    } catch (err) {
      console.error('Apple did not answer', { device: device.id, reason: err instanceof Error ? err.name : 'unknown' })
    }
  }
  return {
    list: outbox.map(phone => ({ user_id: phone.device.user_id, send: () => send(phone) })),
    forget: async () => {
      if (gone.length === 0) return
      const { error } = await admin.from('device_tokens').delete().in('id', gone)
      if (error) console.error('Failed to forget phones', error.code)
    },
  }
}

/**
 * Best-effort fan-out, one notice per person, to their browsers and the phones
 * with the app (see docs/design/SHARE-IOS-2B-app-push.md). Reads both via service
 * role, sends each, and prunes those that the push service reports as gone.
 * Phones always get the fixed text, browsers of whoever hides anything as well.
 * NEVER throws. What does not fit in the time (`startedAt`: when the background
 * work began) or the connections is given up and counted in the log.
 */
export async function sendNotices(notices: Notice[], startedAt: number): Promise<void> {
  try {
    if (notices.length === 0) return
    const payloads = new Map(notices.map(n => [n.to, n.payload]))
    const admin = createAdminClient()
    await sendAll([browsers(admin, payloads), phones(admin, payloads)], startedAt)
  } catch (err) {
    console.error('sendNotices failed', err)
  }
}

type Kind = { looking: boolean; waiting: { device: Device; turn: number }[]; active: number; forget: Devices['forget'] }

/** 0 for everybody's first device, 1 for everybody's second, and so on. */
function byTurns(devices: Device[]): Kind['waiting'] {
  const seen = new Map<string, number>()
  return devices.map(device => {
    const turn = seen.get(device.user_id) ?? 0
    seen.set(device.user_id, turn + 1)
    return { device, turn }
  }).sort((a, b) => a.turn - b.turn)
}

/**
 * Starts with whichever kind is found first. Half of the connections are kept for
 * the other kind for as long as it may need them, so that one that does not answer
 * cannot hold up both. Of equal turns, browsers go first.
 */
async function sendAll(lookups: Promise<Devices>[], startedAt: number): Promise<void> {
  const kinds = lookups.map((): Kind => ({ looking: true, waiting: [], active: 0, forget: NO_DEVICES.forget }))
  const inTime = () => Date.now() - startedAt < LAST_START_MS
  let left = MAX_DEVICES
  let overLimit = 0

  /** Once all are known: which ones, by turn. */
  const choose = () => {
    const all = kinds.flatMap(kind => kind.waiting).sort((a, b) => a.turn - b.turn)
    const chosen = new Set(all.slice(0, left))
    overLimit = all.length - chosen.size
    for (const kind of kinds) kind.waiting = kind.waiting.filter(next => chosen.has(next))
  }
  const mayStart = (kind: Kind): boolean => {
    const others = kinds.filter(other => other !== kind)
    return kind.waiting.length > 0
      && (kind.active < AT_ONCE / kinds.length || others.every(other => !other.looking && other.waiting.length === 0))
      // Somebody's first device may still be found
      && (kind.waiting[0].turn === 0 || others.every(other => !other.looking))
  }
  await new Promise<void>(done => {
    const goOn = () => {
      while (left > 0 && inTime() && kinds.reduce((sum, kind) => sum + kind.active, 0) < AT_ONCE) {
        const [kind] = kinds.filter(mayStart).sort((a, b) => a.waiting[0].turn - b.waiting[0].turn)
        if (!kind) break
        left--
        kind.active++
        void kind.waiting.shift()!.device.send().finally(() => { kind.active--; goOn() })
      }
      if (kinds.every(kind => !kind.looking && kind.active === 0)) done()
    }
    lookups.forEach((lookup, i) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const tooLate = new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error('Took too long')), startedAt + LAST_START_MS - Date.now()) })
      void Promise.race([lookup, tooLate])
        .then(({ list, forget }) => { kinds[i].waiting = byTurns(list); kinds[i].forget = forget })
        .catch(err => console.error('Looking up devices failed', err))
        .finally(() => { clearTimeout(timer); kinds[i].looking = false; if (kinds.every(kind => !kind.looking)) choose(); goOn() })
    })
  })

  const outOfTime = kinds.reduce((sum, kind) => sum + kind.waiting.length, 0)
  if (outOfTime + overLimit > 0) console.warn('Push notices given up', { outOfTime, overLimit })
  await Promise.all(kinds.map(kind => kind.forget().catch(err => console.error('Forgetting devices failed', err))))
}
