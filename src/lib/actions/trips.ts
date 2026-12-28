// src/lib/actions/trips.ts
'use server'

import { getCaller } from '@/lib/supabase/caller'
import { createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { foreignToTwdRate, FOREIGN_CURRENCIES } from '@/lib/utils/currency'
import { UNSURE, writeError } from '@/lib/utils/rpc-outcome'
import { LEDGER_TYPE_VALUES } from '@/lib/utils/ledger-type'
import type { ForeignCurrency, LedgerType } from '@/types/database'

/** `request_id`: the same however often one filled-in form is sent. `user_id`: who filled it in. */
export async function createTripAction(formData: FormData): Promise<{ tripId: string } | { error: string; changed: true; tripId?: string; gone?: true } | ReturnType<typeof writeError>> {
  const requestId = formData.get('request_id')
  if (!requestId) return { error: '網站剛剛更新，這次沒有建立。請重新整理後再試一次。' }

  const name = formData.get('name') as string
  const type = formData.get('type') as string
  const dateMode = formData.get('date_mode') as string
  let startDate = (formData.get('start_date') as string) || null
  let endDate = (formData.get('end_date') as string) || null
  if (dateMode === 'single') endDate = startDate
  if (dateMode === 'none') { startDate = null; endDate = null }

  if (!name?.trim()) return { error: '請輸入帳本名稱' }
  if (!(LEDGER_TYPE_VALUES as readonly string[]).includes(type)) return { error: '請選擇帳本類型' }

  // FX off = no foreign_currency field submitted → both null (pure-TWD ledger)
  const foreignCurrency = (formData.get('foreign_currency') as string) || null
  let exchangeRate: number | null = null
  if (foreignCurrency !== null) {
    if (!(FOREIGN_CURRENCIES as readonly string[]).includes(foreignCurrency)) {
      return { error: '請選擇有效外幣' }
    }
    exchangeRate = parseFloat(formData.get('exchange_rate') as string)
    if (isNaN(exchangeRate) || exchangeRate <= 0) return { error: '請輸入有效匯率' }
  }

  const supabase = await createClient()
  const { user, error: refused } = await getCaller(supabase)
  if (!user) return { error: refused }
  if (user.id !== formData.get('user_id')) return { error: '登入的帳號換了，這次沒有建立。請重新整理。' }
  const { data, error } = await supabase.rpc('create_trip_once', {
    p_request_id: requestId,
    p_name: name.trim(),
    p_type: type as LedgerType,
    p_exchange_rate: exchangeRate,
    p_foreign_currency: foreignCurrency,
    p_start_date: startDate,
    p_end_date: endDate,
  })

  if (error) return writeError(error, error.message)
  const { status, trip_id: tripId } = (data ?? {}) as { status?: unknown; trip_id?: unknown }
  if (status === 'gone') return { error: '這本帳本先前已經建立，後來被刪除了。要再建一本，請再按一次「建立」。', changed: true, gone: true }
  if (typeof tripId !== 'string') return { error: UNSURE, unsure: true }
  if (status === 'changed') return { error: '前一次送出的已經建立好了，這次改的沒有存。請打開那本帳本，再到「設定」修改。', changed: true, tripId }
  return status === 'created' || status === 'already_done' ? { tripId } : { error: UNSURE, unsure: true }
}

export async function updateTripInfoAction(tripId: string, formData: FormData) {
  const name = formData.get('name') as string
  const type = (formData.get('type') as string) || null
  const dateMode = formData.get('date_mode') as string
  let startDate = (formData.get('start_date') as string) || null
  let endDate = (formData.get('end_date') as string) || null
  if (dateMode === 'single') endDate = startDate
  if (dateMode === 'none') { startDate = null; endDate = null }

  if (!name?.trim()) return { error: '請輸入帳本名稱' }
  if (type !== null && !(LEDGER_TYPE_VALUES as readonly string[]).includes(type)) {
    return { error: '請選擇帳本類型' }
  }

  const supabase = await createClient()
  const { error } = await supabase.rpc('update_trip_info', {
    p_trip_id: tripId,
    p_name: name.trim(),
    p_start_date: startDate,
    p_end_date: endDate,
    p_type: type as LedgerType | null,
  })

  if (error) return writeError(error, error.message)
  revalidatePath(`/trips/${tripId}`)
  revalidatePath('/trips')
  return { success: true }
}

/** 抓 USD 基準匯率表，回傳每個外幣→TWD 匯率（抓不到為 null）。 */
export async function fetchForeignRates(): Promise<Record<ForeignCurrency, number | null>> {
  const empty = Object.fromEntries(
    FOREIGN_CURRENCIES.map(c => [c, null]),
  ) as Record<ForeignCurrency, number | null>
  try {
    const res = await fetch('https://tw.rter.info/capi.php', { next: { revalidate: 3600 } })
    const json = (await res.json()) as Record<string, { Exrate: number }>
    const usdRates = Object.fromEntries(
      Object.entries(json).map(([k, v]) => [k, v?.Exrate]),
    ) as Record<string, number>
    return Object.fromEntries(
      FOREIGN_CURRENCIES.map(c => [c, foreignToTwdRate(usdRates, c)]),
    ) as Record<ForeignCurrency, number | null>
  } catch {
    return empty
  }
}

export async function updateExchangeRateAction(tripId: string, rate: number) {
  if (rate <= 0) return { error: '匯率必須大於 0' }
  const supabase = await createClient()
  const { error } = await supabase.rpc('update_trip_exchange_rate', {
    p_trip_id: tripId,
    p_rate: rate,
  })
  if (error) {
    if (error.message.includes('NO_FOREIGN_CURRENCY')) return { error: '此帳本未使用外幣' }
    return writeError(error, error.message)
  }
  revalidatePath(`/trips/${tripId}`)
  revalidatePath(`/trips/${tripId}/balance`)
  return { success: true }
}

/** Switch a trip's foreign currency + rate. Server rejects if the trip already has expenses. */
export async function updateTripCurrencyAction(tripId: string, currency: string, rate: number) {
  if (!(FOREIGN_CURRENCIES as readonly string[]).includes(currency)) return { error: '請選擇有效外幣' }
  if (!(rate > 0)) return { error: '匯率必須大於 0' }

  const supabase = await createClient()
  const { error } = await supabase.rpc('update_trip_currency', {
    p_trip_id: tripId,
    p_foreign_currency: currency,
    p_rate: rate,
  })
  if (error) {
    if (error.message.includes('HAS_EXPENSES')) return { error: '已有費用，無法變更幣別' }
    return writeError(error, error.message)
  }
  revalidatePath(`/trips/${tripId}`)
  revalidatePath(`/trips/${tripId}/balance`)
  revalidatePath('/trips')
  return { success: true }
}

/** Trip creator only. Deleting one that is already gone counts as done. */
export async function deleteTripAction(tripId: string) {
  const supabase = await createClient()
  const { user, error: refused } = await getCaller(supabase)
  if (!user) return { error: refused }

  const { error, count } = await supabase
    .from('trips')
    .delete({ count: 'exact' })
    .eq('id', tripId)
    .eq('created_by', user.id)

  if (error) return writeError(error, '沒有刪除，請再試一次。')
  if (count === 0) {
    const { data, error: readError } = await supabase.from('trips').select('id').eq('id', tripId)
    if (readError) return { error: UNSURE, unsure: true }
    if (data.length > 0) return { error: '只有帳本建立者可以刪除帳本' }
  }

  revalidatePath('/trips')
  return { success: true }
}
