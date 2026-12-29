// src/lib/actions/profile.ts
'use server'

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

/**
 * Deletes the caller's account. The auth user (and OAuth identity) is
 * removed; the profiles row stays as an anonymized tombstone so shared
 * trip ledgers keep computing and display「已刪除使用者」.
 */
export async function deleteAccountAction() {
  const supabase = await createClient()
  const { user, error: refused } = await getCaller(supabase)
  if (!user) return { error: refused }

  const admin = createAdminClient()

  const { error: pushError } = await admin
    .from('push_subscriptions')
    .delete()
    .eq('user_id', user.id)
  if (pushError) {
    console.error('Failed to delete push subscriptions', pushError)
    return { error: '帳號還沒有刪除完，請再按一次。', unsure: true }
  }

  // The profiles row survives as a tombstone, so the payment_accounts FK
  // cascade never fires — delete the bank account explicitly.
  const { error: paymentError } = await admin
    .from('payment_accounts')
    .delete()
    .eq('user_id', user.id)
  if (paymentError) {
    console.error('Failed to delete payment account', paymentError.code)
    return { error: '帳號還沒有刪除完，請再按一次。', unsure: true }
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
    return { error: '帳號還沒有刪除完，請再按一次。', unsure: true }
  }

  const { error: authError } = await admin.auth.admin.deleteUser(user.id)
  if (authError) {
    console.error('Failed to delete auth user', authError)
    return { error: '帳號還沒有刪除完，請再按一次。', unsure: true }
  }

  // Auth user is gone — only clear local session cookies.
  await supabase.auth.signOut({ scope: 'local' }).catch(() => {})
  return { success: true }
}
