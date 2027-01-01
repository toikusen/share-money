import { signToken } from '@/lib/es256'

/** The iPhone app: who signs in there does so to this. */
export const APPLE_CLIENT_ID = 'com.tuyucheng.sharemoney'
const APPLE = 'https://appleid.apple.com'

/** The app stops waiting after 20 s, and asking Auth and the database takes its share. */
const APPLE_TIMEOUT_MS = 6_000
const SECRET_LASTS_S = 300

/** Whose grant it is. It can only be opened again for the same one. */
export type GrantOwner = { userId: string; sub: string; clientId: string }

/** Its message is safe to log: never a code, a token or a key. */
export class AppleTrouble extends Error {}
/** For the log. Any other error could quote what it was working on. */
export const reasonOf = (err: unknown): string => err instanceof AppleTrouble ? err.message : err instanceof Error ? err.name : 'unknown'

function setting(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new AppleTrouble(`${name} is not set`)
  return value
}

async function ask(path: 'token' | 'revoke', clientId: string, params: Record<string, string>): Promise<Response> {
  const [teamId, keyId, privateKey] = [setting('APPLE_SIGNIN_TEAM_ID'), setting('APPLE_SIGNIN_KEY_ID'), setting('APPLE_SIGNIN_PRIVATE_KEY')]
  const now = Math.floor(Date.now() / 1000)
  const secret = await signToken({ keyId, privateKey }, { iss: teamId, iat: now, exp: now + SECRET_LASTS_S, aud: APPLE, sub: clientId })
  const response = await fetch(`${APPLE}/auth/${path}`, {
    method: 'POST',
    body: new URLSearchParams({ client_id: clientId, client_secret: secret, ...params }),
    // A redirect is no answer, and would take the token along
    redirect: 'manual',
    signal: AbortSignal.timeout(APPLE_TIMEOUT_MS),
  })
  if (response.status === 200) return response
  const { error } = await response.json().catch(() => null) ?? {}
  throw new AppleTrouble(`Apple answered ${response.status} ${typeof error === 'string' && /^[a-z_]{1,40}$/.test(error) ? error : ''}`.trim())
}

/**
 * What the code from signing in with Apple is good for. Works once, within five
 * minutes. The id_token comes straight from Apple, so its signature proves nothing more.
 */
export async function exchangeCode(code: string): Promise<{ sub: string; refreshToken: string }> {
  const reply = await (await ask('token', APPLE_CLIENT_ID, { grant_type: 'authorization_code', code })).json()
  const refreshToken: unknown = reply?.refresh_token
  let claims: { iss?: unknown; aud?: unknown; sub?: unknown } | null = null
  try { claims = JSON.parse(Buffer.from(String(reply?.id_token).split('.')[1] ?? '', 'base64url').toString()) } catch { /* Said below; the error would quote it */ }
  if (typeof refreshToken !== 'string' || !refreshToken || claims?.iss !== APPLE || claims.aud !== APPLE_CLIENT_ID || typeof claims.sub !== 'string' || !claims.sub) {
    throw new AppleTrouble('Apple answered something else than a token for this app')
  }
  return { sub: claims.sub, refreshToken }
}

/** Returns only when Apple has confirmed it. One that was revoked before is confirmed as well. */
export async function revokeToken(clientId: string, refreshToken: string): Promise<void> {
  await ask('revoke', clientId, { token: refreshToken, token_type_hint: 'refresh_token' })
}

async function cipher({ userId, sub, clientId }: GrantOwner, iv: Uint8Array<ArrayBuffer>) {
  const raw = Buffer.from(setting('APPLE_TOKEN_KEY'), 'base64')
  if (raw.length !== 32) throw new AppleTrouble('APPLE_TOKEN_KEY is not 32 bytes in base64')
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
  return { key, how: { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(JSON.stringify([userId, sub, clientId])) } }
}

/** Encrypts a refresh token for apple_grants: v1.<iv>.<ciphertext> */
export async function seal(owner: GrantOwner, refreshToken: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const { key, how } = await cipher(owner, iv)
  const sealed = await crypto.subtle.encrypt(how, key, new TextEncoder().encode(refreshToken))
  return `v1.${Buffer.from(iv).toString('base64url')}.${Buffer.from(sealed).toString('base64url')}`
}

export async function unseal(owner: GrantOwner, sealed: string): Promise<string> {
  const [, iv, content] = /^v1\.([\w-]{16})\.([\w-]+)$/.exec(sealed) ?? []
  if (!content) throw new AppleTrouble('What is kept for Apple cannot be read')
  const { key, how } = await cipher(owner, Uint8Array.from(Buffer.from(iv, 'base64url')))
  const token = await crypto.subtle.decrypt(how, key, Uint8Array.from(Buffer.from(content, 'base64url')))
    .catch(() => { throw new AppleTrouble('What is kept for Apple was encrypted with another key, or for somebody else') })
  return new TextDecoder().decode(token)
}
