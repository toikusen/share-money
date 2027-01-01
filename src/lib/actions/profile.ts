// src/lib/actions/profile.ts
'use server'

import { appleSince, revokeApple } from '@/lib/apple-grants'
import { getCaller } from '@/lib/supabase/caller'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { validateDisplayName } from '@/lib/utils/profile'
import { bankName } from '@/lib/utils/banks'
import { validatePaymentAccount, type PaymentAccountInput } from '@/lib/utils/payment-account'
import { writeError } from '@/lib/utils/rpc-outcome'
import { howToGoOn, isStamp, OLD_PAGE, OTHER_ACCOUNT, settingReply, stampParams, type SettingReply, type Stamp } from '@/lib/utils/setting'
import { revalidatePath } from 'next/cache'

const RELOAD = '重新整理就會看到'
type AccountNow = PaymentAccountInput | null
const accountReads = (now: AccountNow) => now
  ? `現在是 ${now.bank_code} ${bankName(now.bank_code)} ${now.account_number}${now.account_holder ? `（${now.account_holder}）` : ''}`
  : '現在沒有收款帳戶'

/** `userId`: whose page the form was on. */
export async function updateDisplayNameAction(stamp: Stamp, userId: string, formData: FormData): Promise<SettingReply | ReturnType<typeof writeError>> {
  if (!isStamp(stamp)) return { error: OLD_PAGE }
  const supabase = await createClient()
  const { user, error: refused } = await getCaller(supabase)
  if (!user) return { error: refused }
  if (user.id !== userId) return { error: OTHER_ACCOUNT }

  const validation = validateDisplayName(formData.get('display_name'))
  if (!validation.ok) return { error: validation.error }

  const { data, error } = await supabase.rpc('save_profile_name', { ...stampParams(stamp), p_user_id: userId, p_name: validation.value })

  if (error) {
    console.error('Failed to update display name', error)
    return writeError(error, '更新失敗，請稍後再試')
  }

  // Display name appears across trips, expenses, and balance pages
  revalidatePath('/', 'layout')
  return settingReply<{ name: string }>(data, '顯示名稱', ({ current }) => `現在是「${current.name}」。${howToGoOn('儲存', RELOAD)}`)
}

/** `userId`: whose page the form was on. */
export async function upsertPaymentAccountAction(stamp: Stamp, userId: string, formData: FormData): Promise<SettingReply | ReturnType<typeof writeError>> {
  if (!isStamp(stamp)) return { error: OLD_PAGE }
  const supabase = await createClient()
  const { user, error: refused } = await getCaller(supabase)
  if (!user) return { error: refused }
  if (user.id !== userId) return { error: OTHER_ACCOUNT }

  const validation = validatePaymentAccount({
    bankCode: formData.get('bank_code'),
    accountNumber: formData.get('account_number'),
    accountHolder: formData.get('account_holder'),
  })
  if (!validation.ok) return { error: validation.error }

  const { data, error } = await supabase.rpc('save_payment_account', { ...stampParams(stamp), p_account: validation.value })

  if (error) {
    // never log account details — the code alone is enough
    console.error('Failed to save payment account', error.code)
    return writeError(error, '儲存失敗，請稍後再試')
  }

  revalidatePath('/settings')
  return settingReply<AccountNow>(data, '收款帳戶', ({ current }) => `${accountReads(current)}。${howToGoOn('儲存', RELOAD)}`)
}

/** `userId`: whose page the button was on. */
export async function deletePaymentAccountAction(stamp: Stamp, userId: string): Promise<SettingReply | ReturnType<typeof writeError>> {
  if (!isStamp(stamp)) return { error: OLD_PAGE }
  const supabase = await createClient()
  const { user, error: refused } = await getCaller(supabase)
  if (!user) return { error: refused }
  if (user.id !== userId) return { error: OTHER_ACCOUNT }

  const { data, error } = await supabase.rpc('drop_payment_account', stampParams(stamp))

  if (error) {
    console.error('Failed to delete payment account', error.code)
    return writeError(error, '刪除失敗，請稍後再試')
  }

  revalidatePath('/settings')
  return settingReply<AccountNow>(data, '收款帳戶', ({ current }) => `${accountReads(current)}，所以沒有刪除。還是要刪除的話，請再按一次「刪除帳戶」。`)
}

export async function signOutAction() {
  const supabase = await createClient()
  await supabase.auth.signOut()
  return { success: true }
}

const HALFWAY = { error: '帳號還在，還沒有刪除完。請再按一次「確認永久刪除」。', unsure: true }

/**
 * Deletes the caller's account. The auth user (and OAuth identity) is
 * removed; the profiles row stays as an anonymized tombstone so shared
 * trip ledgers keep computing and display「已刪除使用者」.
 *
 * Who signs in with Apple, or did: its authorization is revoked before anything is
 * deleted, and unless Apple confirms that, nothing is: `apple: 'kept'`. Without that
 * word Apple is not the reason, and deleting all the same is not offered.
 * `evenIfAppleStays`, only after the person has chosen so: deletes all the same,
 * and `appleLeft` says that they have to remove it themselves on their iPhone.
 */
export async function deleteAccountAction(evenIfAppleStays?: boolean) {
  const supabase = await createClient()
  const { user, error: refused } = await getCaller(supabase)
  if (!user) return { error: refused }

  const admin = createAdminClient()
  const anyway = evenIfAppleStays === true

  const apple = await revokeApple(admin, user)
  const revoked = apple.state === 'none' || apple.state === 'revoked'
  if (!revoked && !anyway) {
    const why = apple.state === 'left' && { apple: 'kept' as const }
    // An earlier try may have got further than this one
    const { data: profile } = await admin.from('profiles').select('deleted_at').eq('id', user.id).maybeSingle()
    if (!profile || profile.deleted_at) return { ...HALFWAY, ...why }
    if (!why) return { error: '現在刪不了，帳號沒有刪除。請稍後再試一次。' }
    return { error: 'Apple 那邊還沒有解除登入授權，所以帳號沒有刪除。請稍後再試一次。', ...why }
  }

  const { error: pushError } = await admin
    .from('push_subscriptions')
    .delete()
    .eq('user_id', user.id)
  if (pushError) {
    console.error('Failed to delete push subscriptions', pushError)
    return HALFWAY
  }

  // The profiles row survives as a tombstone, so the payment_accounts FK
  // cascade never fires — delete the bank account explicitly.
  const { error: paymentError } = await admin
    .from('payment_accounts')
    .delete()
    .eq('user_id', user.id)
  if (paymentError) {
    console.error('Failed to delete payment account', paymentError.code)
    return HALFWAY
  }

  const { error: profileError } = await admin
    .from('profiles')
    .update({
      display_name: '已刪除使用者',
      avatar_url: null,
      deleted_at: new Date().toISOString(),
    })
    .eq('id', user.id)
  if (profileError) {
    console.error('Failed to anonymize profile', profileError)
    return HALFWAY
  }

  // From here on none can be added (save_apple_grant), and the ones there are go with the login
  const since = await appleSince(admin, (await getCaller(supabase)).user, apple.seen)
  if (since !== 'no' && !anyway) return since === 'yes' ? { ...HALFWAY, apple: 'kept' as const } : HALFWAY

  const { error: authError } = await admin.auth.admin.deleteUser(user.id)
  if (authError) {
    console.error('Failed to delete auth user', authError)
    return HALFWAY
  }

  // Auth user is gone — only clear local session cookies.
  await supabase.auth.signOut({ scope: 'local' }).catch(() => {})
  return { success: true, ...((!revoked || since !== 'no') && { appleLeft: true }) }
}
