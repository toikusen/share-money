import type { User } from '@supabase/supabase-js'
import { APPLE_CLIENT_ID, AppleTrouble, exchangeCode, reasonOf, revokeToken, seal, unseal } from '@/lib/apple'
import type { createAdminClient } from '@/lib/supabase/admin'

type Admin = ReturnType<typeof createAdminClient>
/** `missed_at`: a newer one could not be kept */
type Grant = { sub: string; client_id: string; sealed: string; missed_at: string | null }

const DATABASE_TIMEOUT_MS = 5_000

/** Apple's ids for the person. Throws when Auth does not say how they sign in: that is not the same as "without Apple". */
function appleIds(user: User): string[] {
  if (!Array.isArray(user.identities)) throw new AppleTrouble('Auth did not say how this person signs in')
  return user.identities.filter(identity => identity.provider === 'apple').map(identity => identity.id)
}

async function readGrants(admin: Admin, userId: string): Promise<Grant[]> {
  const { data, error } = await admin.from('apple_grants').select('sub, client_id, sealed, missed_at').eq('user_id', userId).abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
  if (error || !Array.isArray(data)) throw new AppleTrouble(`Reading what is kept for Apple failed: ${error?.code || 'odd answer'}`)
  return data
}

/** `sealed` null: notes that there is a newer one than what is kept */
const save = (admin: Admin, userId: string, sub: string, sealed: string | null) =>
  admin.rpc('save_apple_grant', { p_user_id: userId, p_sub: sub, p_client_id: APPLE_CLIENT_ID, p_sealed: sealed }).abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))

/**
 * Turns the code from signing in into what deleting the account will need, and
 * keeps it. Never throws: the login itself is fine without. `missed`: not kept, and
 * noted, so that an older one does not pass for it. `unknown`: that failed as well.
 * `foreign`: it is certain that the code is not of an Apple account of theirs, so
 * there is nothing to keep: linking it was refused.
 */
export async function keepGrant(admin: Admin, user: User, code: string): Promise<'kept' | 'missed' | 'unknown' | 'foreign'> {
  /** Which of their Apple accounts it may have been */
  let about: string[] = []
  try {
    about = appleIds(user)
    // Not even asked: a code that is too old would only look like a failure
    if (about.length === 0) return 'foreign'
    const { sub, refreshToken } = await exchangeCode(code)
    about = about.filter(id => id === sub)
    if (about.length === 0) return 'foreign'
    const { error } = await save(admin, user.id, sub, await seal({ userId: user.id, sub, clientId: APPLE_CLIENT_ID }, refreshToken))
    if (!error) return 'kept'
    if (error.message?.includes('SIGNED_OUT')) {
      // The account was deleted meanwhile, on another device: nobody would revoke this one any more
      about = []
      await revokeToken(APPLE_CLIENT_ID, refreshToken)
    }
    throw new AppleTrouble(`Keeping it failed: ${error.code || 'no answer'}`)
  } catch (err) {
    console.error('Nothing kept for revoking Apple', reasonOf(err))
  }
  const noted = await Promise.all(about.map(async sub => !(await save(admin, user.id, sub, null)).error)).catch(() => [false])
  if (noted.every(Boolean)) return 'missed'
  console.error('Failed to note that the newest Apple authorization was not kept')
  return 'unknown'
}

/** `none`: nothing to revoke. `left`: at least one is not known to be revoked. `unread`: they do not use Apple, and whether something is kept from before cannot be read. `seen`: the Apple accounts and grants it was about. */
export type Revoked = { state: 'none' | 'revoked' | 'left' | 'unread'; seen: string[] }
const markOf = (grant: Grant) => JSON.stringify([grant.sub, grant.client_id, grant.sealed, grant.missed_at])

/**
 * Takes back every authorization that Apple has for this account, also of an Apple
 * account that is not linked any more. Never throws; anything unclear is `left`, or `unread`.
 */
export async function revokeApple(admin: Admin, user: User): Promise<Revoked> {
  let seen: string[] = []
  let unclear: 'left' | 'unread' = 'left'
  try {
    const ids = appleIds(user)
    if (ids.length === 0) unclear = 'unread'
    const grants = await readGrants(admin, user.id)
    unclear = 'left'
    seen = [...ids, ...grants.map(markOf)]
    if (seen.length === 0) return { state: 'none', seen }
    const results = await Promise.allSettled(grants.map(async ({ sub, client_id: clientId, sealed, missed_at: missedAt }) => {
      await revokeToken(clientId, await unseal({ userId: user.id, sub, clientId }, sealed))
      if (missedAt) throw new AppleTrouble('There is a newer one that was not kept')
    }))
    const reasons = results.flatMap(result => result.status === 'rejected' ? [reasonOf(result.reason)] : [])
    if (ids.some(id => !grants.some(grant => grant.sub === id))) reasons.push('Nothing was kept for an Apple account')
    if (reasons.length === 0) return { state: 'revoked', seen }
    console.error('Apple authorization not revoked', reasons)
  } catch (err) {
    console.error('Apple authorization not revoked', reasonOf(err))
  }
  return { state: unclear, seen }
}

/** Whether another device signed in with Apple or linked it since `revokeApple`. `user`: as Auth knows them now. */
export async function appleSince(admin: Admin, user: User | null, seen: string[]): Promise<'no' | 'yes' | 'unknown'> {
  try {
    if (!user) throw new AppleTrouble('Auth did not answer')
    const now = [...appleIds(user), ...(await readGrants(admin, user.id)).map(markOf)]
    return now.every(mark => seen.includes(mark)) ? 'no' : 'yes'
  } catch (err) {
    console.error('Failed to look for another Apple authorization', reasonOf(err))
    return 'unknown'
  }
}
