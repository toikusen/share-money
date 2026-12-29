import type { createAdminClient } from '@/lib/supabase/admin'
import type { AppDevice } from '@/lib/apns-request'

type Admin = ReturnType<typeof createAdminClient>
type Environment = AppDevice['environment']
type Key = { keyId: string; teamId: string; privateKey: string }
type Settings = { topic: string; keys: Partial<Record<Environment, Key>> }

/** For the lookup and for the provider token, each. The website's notices do not wait for them. */
const DATABASE_TIMEOUT_MS = 5_000

const setting = (name: string) => process.env[name]?.trim() ?? ''

/**
 * The keys for Apple's push service; null switches notices for the app off. Apple
 * gives out keys for one environment only, so each has its own and works without
 * the other: `sandbox` for an app installed from Xcode, `production` for TestFlight and the store.
 */
function readSettings(): Settings | null {
  const [teamId, topic] = [setting('APNS_TEAM_ID'), setting('APNS_TOPIC')]
  const keys: Settings['keys'] = {}
  const missing: string[] = []
  for (const environment of ['sandbox', 'production'] as const) {
    const names = [`APNS_${environment.toUpperCase()}_KEY_ID`, `APNS_${environment.toUpperCase()}_PRIVATE_KEY`]
    const [keyId, privateKey] = names.map(setting)
    if (keyId && privateKey) keys[environment] = { keyId, teamId, privateKey }
    else if (keyId || privateKey) missing.push(...names.filter(name => !setting(name)))
  }
  const anyKey = Object.keys(keys).length > 0
  if (anyKey || missing.length > 0 || teamId || topic) {
    if (!teamId) missing.push('APNS_TEAM_ID')
    if (!topic) missing.push('APNS_TOPIC')
    if (!anyKey && missing.length === 0) missing.push('APNS_*_KEY_ID', 'APNS_*_PRIVATE_KEY')
  }
  if (missing.length > 0) console.error('Notices for the app: settings are missing', missing)
  return anyKey && teamId && topic ? { topic, keys } : null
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

/** The provider token that all instances use: a new one of ours, or the one somebody else was quicker with. */
async function renew(admin: Admin, key: Key, signer: string): Promise<string> {
  const issuedAt = Math.floor(Date.now() / 1000)
  const offer = { p_signer: signer, p_token: await sign(key, issuedAt), p_issued_at: new Date(issuedAt * 1000).toISOString() }
  const { data, error } = await admin.rpc('share_provider_token', offer).abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
  if (error || !isToken(data)) throw new Error(`No shared provider token: ${error?.code || 'refused'}`)
  return data
}

/** Only our own messages: one about the key could quote it. */
const reasonOf = (err: unknown) => err instanceof Error && err.constructor === Error ? err.message : 'the key or the connection'

/**
 * The phones of these people, each with the provider token for its environment.
 * Empty when nothing can be sent to phones: switched off, no phone, or no
 * provider token that all instances share. Never one of its own: Apple refuses
 * senders that change it too often. Never throws.
 */
export async function readOutbox(admin: Admin, userIds: string[]): Promise<{ device: AppDevice; topic: string; providerToken: string }[]> {
  try {
    const settings = readSettings()
    if (!settings) return []
    const signers: Partial<Record<Environment, string>> = {}
    for (const environment of Object.keys(settings.keys) as Environment[]) signers[environment] = await signerOf(settings.keys[environment]!)

    const { data, error } = await admin.rpc('apns_outbox', { p_user_ids: userIds, p_signers: signers }).abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error || !Array.isArray(data?.devices)) throw new Error(`Looking up phones failed: ${error?.code || 'odd answer'}`)
    const devices = (data.devices as unknown[]).filter(isDevice).filter(device => settings.keys[device.environment])

    // One environment without a token does not stop the other
    const tokens = new Map<Environment, string>()
    await Promise.all([...new Set(devices.map(device => device.environment))].map(async environment => {
      try {
        const shared: unknown = data.provider_tokens?.[environment]
        tokens.set(environment, isToken(shared) ? shared : await renew(admin, settings.keys[environment]!, signers[environment]!))
      } catch (err) {
        console.error('No notices for the app this time', environment, reasonOf(err))
      }
    }))
    return devices.flatMap(device => {
      const providerToken = tokens.get(device.environment)
      return providerToken ? [{ device, topic: settings.topic, providerToken }] : []
    })
  } catch (err) {
    console.error('No notices for the app this time', reasonOf(err))
    return []
  }
}
