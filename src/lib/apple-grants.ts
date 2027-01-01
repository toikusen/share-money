import type { User } from '@supabase/supabase-js'
import { APPLE_CLIENT_ID, AppleTrouble, exchangeCode, reasonOf, revokeToken, seal, unseal } from '@/lib/apple'
import type { createAdminClient } from '@/lib/supabase/admin'

type Admin = ReturnType<typeof createAdminClient>
/** One Apple account of somebody. `latest`: kept after its last sign-in; an older one may be revoked already, and Apple does not tell. */
type Grant = { sub: string; client_id: string | null; sealed: string | null; latest: boolean; signed_in_at: string | null }

const DATABASE_TIMEOUT_MS = 5_000

/** Apple's ids for the person. Throws when Auth does not say how they sign in: that is not the same as "without Apple". */
function appleIds(user: User): string[] {
  if (!Array.isArray(user.identities)) throw new AppleTrouble('Auth did not say how this person signs in')
  return user.identities.filter(identity => identity.provider === 'apple').map(identity => identity.id)
}

async function readGrants(admin: Admin, userId: string): Promise<Grant[]> {
  const { data, error } = await admin.rpc('apple_grants_of', { p_user_id: userId }).abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
  if (error || !Array.isArray(data)) throw new AppleTrouble(`Reading what is kept for Apple failed: ${error?.code || 'odd answer'}`)
  return data
}

/**
 * Turns the code from signing in into what deleting the account will need, and
 * keeps it. Throws when it could not: the login itself is fine without.
 */
export async function keepGrant(admin: Admin, user: User, code: string): Promise<void> {
  const mine = appleIds(user)
  const { sub, refreshToken } = await exchangeCode(code)
  if (!mine.includes(sub)) throw new AppleTrouble('The code belongs to another Apple account')
  const sealed = await seal({ userId: user.id, sub, clientId: APPLE_CLIENT_ID }, refreshToken)
  const { error } = await admin.rpc('save_apple_grant', { p_user_id: user.id, p_sub: sub, p_client_id: APPLE_CLIENT_ID, p_sealed: sealed })
    .abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
  if (!error) return
  // The account was deleted meanwhile, on another device: nobody would revoke this one any more
  if (error.message?.includes('SIGNED_OUT')) await revokeToken(APPLE_CLIENT_ID, refreshToken)
  throw new AppleTrouble(`Keeping it failed: ${error.code || 'no answer'}`)
}

/** `none`: signs in without Apple. `left`: at least one is not known to be revoked. `seen`: the sign-ins and grants it was about. */
export type Revoked = { state: 'none' | 'revoked' | 'left'; seen: string[] }
const markOf = (grant: Grant) => JSON.stringify([grant.sub, grant.client_id, grant.sealed, grant.signed_in_at])

/** Takes back every authorization that Apple has for this account. Never throws; anything unclear is `left`. */
export async function revokeApple(admin: Admin, user: User): Promise<Revoked> {
  let seen: string[] = []
  try {
    const ids = appleIds(user)
    if (ids.length === 0) return { state: 'none', seen }
    const grants = await readGrants(admin, user.id)
    seen = grants.map(markOf)
    const results = await Promise.allSettled(grants.map(async ({ sub, client_id: clientId, sealed, latest }) => {
      if (!clientId || !sealed) throw new AppleTrouble('Nothing was kept for an Apple account')
      await revokeToken(clientId, await unseal({ userId: user.id, sub, clientId }, sealed))
      if (latest !== true) throw new AppleTrouble('What was kept is older than the last sign-in with Apple')
    }))
    const reasons = results.flatMap(result => result.status === 'rejected' ? [reasonOf(result.reason)] : [])
    if (ids.some(id => !grants.some(grant => grant.sub === id))) reasons.push('Nothing was kept for an Apple account')
    if (reasons.length === 0) return { state: 'revoked', seen }
    console.error('Apple authorization not revoked', reasons)
  } catch (err) {
    console.error('Apple authorization not revoked', reasonOf(err))
  }
  return { state: 'left', seen }
}

/** Whether somebody signed in with Apple, or linked it, on another device since `revokeApple`. */
export async function appleSince(admin: Admin, userId: string, { state, seen }: Revoked): Promise<'no' | 'yes' | 'unknown'> {
  try {
    if (state !== 'none') return (await readGrants(admin, userId)).some(grant => !seen.includes(markOf(grant))) ? 'yes' : 'no'
    const { data, error } = await admin.auth.admin.getUserById(userId)
    if (error || !data.user) throw new AppleTrouble('Auth did not answer')
    return appleIds(data.user).length ? 'yes' : 'no'
  } catch (err) {
    console.error('Failed to look for another Apple authorization', reasonOf(err))
    return 'unknown'
  }
}
