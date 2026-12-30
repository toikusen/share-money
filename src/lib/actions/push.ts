'use server'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { appCaller } from '@/lib/supabase/app-caller'
import { SIGN_IN, type AccessError } from '@/lib/utils/access'
import { writeError } from '@/lib/utils/rpc-outcome'

/**
 * Upsert the caller's subscription via service role keyed on endpoint, so a
 * device re-used across accounts gets reassigned to the current user
 * (endpoint is UNIQUE; a plain RLS upsert would be blocked when the row still
 * belongs to the previous account).
 */
export async function saveSubscriptionAction(sub: { endpoint: string; p256dh: string; auth: string }) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: '未登入' }

  const admin = createAdminClient()
  const { error } = await admin
    .from('push_subscriptions')
    .upsert(
      { user_id: user.id, endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
      { onConflict: 'endpoint' },
    )
  if (error) {
    console.error('saveSubscription failed', error)
    return { error: '無法儲存通知訂閱' }
  }
  return { success: true }
}

export async function deleteSubscriptionAction(endpoint: string) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { success: true }
  // RLS delete policy scopes this to the caller's own rows.
  await supabase.from('push_subscriptions').delete().eq('endpoint', endpoint)
  return { success: true }
}

const ONLY_IN_APP = '只有 App 可以設定手機通知，沒有變更。'
/** `final`: the same phone and login will always be refused, so the app stops trying. */
type DeviceReply = { success: true } | { error: string; final?: true } | AccessError | ReturnType<typeof writeError>

/**
 * The phone with the app from now on gets the notices of whoever is asking, and
 * nobody else's; until this login ends. For the app after every start and login.
 */
export async function saveDeviceAction(device: { token: string; environment: 'sandbox' | 'production'; appVersion: string }): Promise<DeviceReply> {
  if (!appCaller()) return { error: ONLY_IN_APP }
  const { token, environment, appVersion } = device ?? {}
  if (typeof token !== 'string' || !/^([0-9a-f]{2}){16,255}$/i.test(token)
    || (environment !== 'sandbox' && environment !== 'production')
    || typeof appVersion !== 'string' || !/^[0-9A-Za-z.()+ -]{1,40}$/.test(appVersion)) return { error: '這支手機的通知沒有設定好，請更新 App 後再試。', final: true }

  const supabase = await createClient()
  const { error } = await supabase.rpc('save_device_token', { p_token: token, p_environment: environment, p_app_version: appVersion })
  if (!error) return { success: true }
  if (error.message.includes('SIGNED_OUT')) return { error: SIGN_IN, access: 'login' }
  if (error.message.includes('NEWER_LOGIN')) return { error: '這支手機後來有人重新登入過，沒有變更。', final: true }
  console.error('Failed to save a phone', error.code)
  return writeError(error, '通知沒有設定好，請稍後再試。')
}

/** Before signing out of the app: afterwards nobody may do this for the caller any more. */
export async function forgetDeviceAction(token: string): Promise<DeviceReply> {
  if (!appCaller()) return { error: ONLY_IN_APP }
  if (typeof token !== 'string' || !token) return { error: '沒有指定手機，沒有變更。' }
  const supabase = await createClient()
  // Only what this very login saved. None = removed before, or saved by a later login.
  const { error } = await supabase.rpc('forget_device_token', { p_token: token })
  if (!error) return { success: true }
  console.error('Failed to forget a phone', error.code)
  return writeError(error, '通知沒有關掉，請稍後再試。')
}
