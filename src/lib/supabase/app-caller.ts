import { AsyncLocalStorage } from 'node:async_hooks'
import { createClient, type SupabaseClient, type User } from '@supabase/supabase-js'
import { isSignedOut } from '@/lib/utils/access'

/** Whoever the token of an app request belongs to, and the database as they may see it. */
type AppCaller = { supabase: SupabaseClient; user: User }

const current = new AsyncLocalStorage<AppCaller>()

/** Set while answering a request of the app (see lib/app-api.ts), background work included; never for the website. */
export const appCaller = (): AppCaller | undefined => current.getStore()
export const asAppCaller = <T>(caller: AppCaller, task: () => T): T => current.run(caller, task)

/** Below the 20 s after which the app stops waiting: refused in time means that nothing was written. */
const AUTH_LIMIT_MS = 10_000

/**
 * Who sent this Authorization header. Only Auth can say so: asking it also finds
 * out about logins that were ended and accounts that were deleted. The same token
 * goes to the database, so the two can never be different people.
 */
export async function readCaller(authorization: string): Promise<AppCaller | { refused: 'login' | 'unknown' }> {
  const token = /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/i.exec(authorization)?.[1]
  if (!token) return { refused: 'login' }

  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const { data, error } = await Promise.race([
      supabase.auth.getUser(token),
      new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error('Auth took too long')), AUTH_LIMIT_MS) }),
    ])
    if (data.user?.id) return { supabase, user: data.user }
    return { refused: error && isSignedOut(error) ? 'login' : 'unknown' }
  } catch (err) {
    console.error('Failed to ask whose token it is', err)
    return { refused: 'unknown' }
  } finally {
    clearTimeout(timer)
  }
}
