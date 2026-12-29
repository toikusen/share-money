import type { createAdminClient } from '@/lib/supabase/admin'
import type { AppDevice } from '@/lib/apns-request'

type Admin = ReturnType<typeof createAdminClient>
type Key = { keyId: string; teamId: string; privateKey: string; topic: string }

/** For the lookup and for the provider token, each. The website's notices do not wait for them. */
const DATABASE_TIMEOUT_MS = 5_000

const NAMES = { keyId: 'APNS_KEY_ID', teamId: 'APNS_TEAM_ID', privateKey: 'APNS_PRIVATE_KEY', topic: 'APNS_TOPIC' } as const

/** The key for Apple's push service; null switches notices for the app off. */
function readKey(): Key | null {
  const key = { keyId: '', teamId: '', privateKey: '', topic: '' }
  for (const field of Object.keys(NAMES) as (keyof Key)[]) key[field] = process.env[NAMES[field]]?.trim() ?? ''
  const missing = (Object.keys(NAMES) as (keyof Key)[]).filter(field => !key[field])
  if (missing.length === 0) return key
  if (missing.length < 4) console.error('No notices for the app: settings are missing', missing.map(field => NAMES[field]))
  return null
}

const base64Url = (bytes: ArrayBuffer | Uint8Array) => Buffer.from(bytes as Uint8Array).toString('base64url')
const encode = (value: object) => base64Url(new TextEncoder().encode(JSON.stringify(value)))

/** Which key signs, without telling anything about it. */
async function signerOf({ teamId, keyId, privateKey }: Key): Promise<string> {
  return base64Url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode([teamId, keyId, privateKey].join('\n'))))
}

async function sign({ teamId, keyId, privateKey }: Key, issuedAt: number): Promise<string> {
  // A secret pasted on one line has \n as two characters
  const der = Buffer.from(privateKey.replace(/\\n/g, '\n').replace(/-----[^-]+-----/g, '').replace(/\s/g, ''), 'base64')
  const algorithm = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' }
  const secret = await crypto.subtle.importKey('pkcs8', der, algorithm, false, ['sign'])
  const content = `${encode({ alg: 'ES256', kid: keyId })}.${encode({ iss: teamId, iat: issuedAt })}`
  return `${content}.${base64Url(await crypto.subtle.sign(algorithm, secret, new TextEncoder().encode(content)))}`
}

const isDevice = (value: unknown): value is AppDevice => {
  const device = value as AppDevice | null
  return typeof device?.id === 'string' && typeof device.user_id === 'string' && typeof device.token === 'string'
    && /^[0-9a-f]+$/.test(device.token) && (device.environment === 'sandbox' || device.environment === 'production')
}
const isToken = (value: unknown): value is string => typeof value === 'string' && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(value)

/**
 * The phones of these people and what Apple wants to see from the sender, or null
 * when nothing can be sent to phones: switched off, no phone, or no provider
 * token that all instances share. Never one of its own: Apple refuses senders
 * that change it too often. Never throws.
 */
export async function readOutbox(admin: Admin, userIds: string[]): Promise<{ devices: AppDevice[]; topic: string; providerToken: string } | null> {
  try {
    const key = readKey()
    if (!key) return null
    const signer = await signerOf(key)
    const { data, error } = await admin.rpc('apns_outbox', { p_user_ids: userIds, p_signer: signer }).abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error || !Array.isArray(data?.devices)) throw new Error(`Looking up phones failed: ${error?.code || 'odd answer'}`)
    const devices = (data.devices as unknown[]).filter(isDevice)
    if (devices.length === 0) return null

    let providerToken: unknown = data.provider_token
    if (!isToken(providerToken)) {
      const issuedAt = Math.floor(Date.now() / 1000)
      const offer = { p_signer: signer, p_token: await sign(key, issuedAt), p_issued_at: new Date(issuedAt * 1000).toISOString() }
      const shared = await admin.rpc('share_provider_token', offer).abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
      if (shared.error || !isToken(shared.data)) throw new Error(`No shared provider token: ${shared.error?.code || 'refused'}`)
      providerToken = shared.data
    }
    return { devices, topic: key.topic, providerToken: providerToken as string }
  } catch (err) {
    // Only our own messages: one about the key could quote it
    console.error('No notices for the app this time', err instanceof Error && err.constructor === Error ? err.message : 'the key or the connection')
    return null
  }
}
