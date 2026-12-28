import type { SupabaseClient, User } from '@supabase/supabase-js'
import { isSignedOut, NO_ANSWER, SIGN_IN } from '@/lib/utils/access'

type Caller = { user: User; error?: undefined } | { user: null; error: string; signedOut: boolean }

/** Who is asking, or what to tell them: no answer from Auth does not mean signed out. */
export async function getCaller(supabase: Pick<SupabaseClient, 'auth'>): Promise<Caller> {
  const { data, error } = await supabase.auth.getUser().catch((thrown: unknown) => {
    console.error('Failed to ask who is signed in', thrown)
    return { data: { user: null }, error: { name: 'Unknown' } }
  })
  if (data.user) return { user: data.user }
  const signedOut = isSignedOut(error)
  return { user: null, error: signedOut ? SIGN_IN : NO_ANSWER, signedOut }
}
