'use server'

import { revalidatePath } from 'next/cache'
import { keepGrant } from '@/lib/apple-grants'
import { createAdminClient } from '@/lib/supabase/admin'
import { appCaller } from '@/lib/supabase/app-caller'
import { getCaller } from '@/lib/supabase/caller'
import { createClient } from '@/lib/supabase/server'

/**
 * After signing in with Apple in the app, or linking it: keeps what revoking needs
 * when the account is deleted, and takes over the name, which Apple tells only the
 * first time. The login is fine whatever comes of it, so neither is an error.
 * `kept`: deleting the account can revoke Apple's authorization. `again`: not kept, and not
 * even noted, so the app has to send it once more. `foreign`: not their Apple account, so
 * nothing is missing.
 * `named`: the account had no name yet and has this one now.
 */
export async function saveAppleGrantAction(code: string, name?: string | null) {
  if (!appCaller()) return { error: '只有 App 可以用 Apple 登入，沒有變更。' }
  if (typeof code !== 'string' || !/^[\w.~+/=-]{1,2000}$/.test(code)) return { error: 'Apple 的登入資料不對，沒有變更。' }
  const { user, error: refused } = await getCaller(await createClient())
  if (!user) return { error: refused }

  const admin = createAdminClient()
  const [kept, named] = await Promise.all([
    keepGrant(admin, user, code),
    takeName(admin, user.id, name),
  ])
  if (named) revalidatePath('/', 'layout')
  return { success: true, kept: kept === 'kept', named, ...(kept === 'unknown' && { again: true }), ...(kept === 'foreign' && { foreign: true }) }
}

async function takeName(admin: ReturnType<typeof createAdminClient>, userId: string, name: unknown): Promise<boolean> {
  if (typeof name !== 'string' || !name.trim()) return false
  const { data, error } = await admin.rpc('name_new_member', { p_user_id: userId, p_name: name })
  if (error) console.error('Failed to take over the name from Apple', error.code)
  return data === true
}
