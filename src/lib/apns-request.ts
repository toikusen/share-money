/** A phone as the database knows it (0037). */
export type AppDevice = { id: string; user_id: string; token: string; environment: 'sandbox' | 'production' }

export const APNS_HOSTS = { sandbox: 'https://api.sandbox.push.apple.com', production: 'https://api.push.apple.com' }

type AppMessage = { title: string; body: string; url: string }
type Sender = { topic: string; providerToken: string }

/**
 * Hands one notice to Apple. The only place that knows how: sending another way
 * replaces this function and nothing else. `gone`: Apple says the phone no longer
 * takes notices from this app. Throws when there was no answer.
 */
export async function askApple(device: AppDevice, message: AppMessage, sender: Sender, ttl: number, signal: AbortSignal): Promise<{ status: 'sent' | 'gone' } | { status: 'refused'; code: number; reason: string }> {
  const res = await fetch(`${APNS_HOSTS[device.environment]}/3/device/${device.token}`, {
    method: 'POST',
    headers: {
      authorization: `bearer ${sender.providerToken}`,
      'content-type': 'application/json',
      'apns-topic': sender.topic,
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-expiration': String(Math.floor(Date.now() / 1000) + ttl),
    },
    body: JSON.stringify({ aps: { alert: { title: message.title, body: message.body }, sound: 'default' }, url: message.url }),
    // The provider token is for Apple only
    redirect: 'manual',
    signal,
  })
  if (res.status === 200 || res.status === 410) {
    // An unread answer keeps its connection
    await res.body?.cancel()
    return { status: res.status === 200 ? 'sent' : 'gone' }
  }
  const reason = /"reason"\s*:\s*"(\w{1,60})"/.exec(await res.text())?.[1] ?? 'unknown'
  return { status: 'refused', code: res.status, reason }
}
