// src/lib/actions/trips.ts
'use server'

import { getCaller } from '@/lib/supabase/caller'
import { createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { foreignToTwdRate, FOREIGN_CURRENCIES } from '@/lib/utils/currency'
import { UNSURE, writeError } from '@/lib/utils/rpc-outcome'
import { formatTripDateRange } from '@/lib/utils/datetime'
import { LEDGER_TYPES, LEDGER_TYPE_VALUES } from '@/lib/utils/ledger-type'
import { howToGoOn, isStamp, OLD_PAGE, settingReply, stampParams, type SettingReply, type Stamp } from '@/lib/utils/setting'
import { isFields, readTripInfo, type TripInfoField } from '@/lib/utils/trip-info'
import type { ForeignCurrency, LedgerType } from '@/types/database'

const NOT_SAVED = '沒有存成功，請再試一次。'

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

type TripSettingsNow = { name: string; type: LedgerType; start: string | null; end: string | null; currency: ForeignCurrency | null; rate: number | null; has_expenses: boolean }

const CLOSE = '請按「關閉」'
const rateReads = ({ currency, rate }: TripSettingsNow) => currency ? `現在是 1 ${currency} = ${Number(rate)} TWD` : '現在沒有使用外幣'

const INFO: Record<TripInfoField, { label: string; reads: (now: TripSettingsNow) => string }> = {
  name: { label: '名稱', reads: now => `「${now.name}」` },
  type: { label: '類型', reads: now => `「${LEDGER_TYPES.find(t => t.value === now.type)?.label ?? now.type}」` },
  dates: { label: '日期', reads: now => formatTripDateRange(now.start, now.end) || '「不指定」' },
}

/** `fields`: what to change; the others stay as they are by now. */
export async function updateTripInfoAction(stamp: Stamp, tripId: string, fields: TripInfoField[], formData: FormData): Promise<SettingReply | ReturnType<typeof writeError>> {
  if (!isStamp(stamp) || !isFields(fields)) return { error: OLD_PAGE }
  const info = readTripInfo(formData)
  if (!info.name) return { error: '請輸入帳本名稱' }
  if (!(LEDGER_TYPE_VALUES as readonly string[]).includes(info.type)) return { error: '請選擇帳本類型' }

  const supabase = await createClient()
  const { data, error } = await supabase.rpc('save_trip_info', {
    ...stampParams(stamp),
    p_trip_id: tripId,
    p_changes: Object.fromEntries(fields.map(field => [field, info[field]])),
  })

  if (error) return writeError(error, error.message.includes('NOT_OWNER') ? '只有帳本建立者可以修改，這次沒有存。' : NOT_SAVED)
  revalidatePath(`/trips/${tripId}`)
  revalidatePath('/trips')
  const changed = (blocked: string[]) => (Object.keys(INFO) as TripInfoField[]).filter(field => blocked.includes(field)).map(field => INFO[field])
  return settingReply<TripSettingsNow>(data, now => `帳本的${changed(now.fields).map(f => f.label).join('、')}`, ({ current, fields: blocked }) =>
    `現在是${changed(blocked).map(f => f.reads(current)).join('、')}。${howToGoOn('儲存名稱和日期', CLOSE)}`)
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

/** `currency`: the one the page showed; a rate for another one means nothing. */
export async function updateExchangeRateAction(stamp: Stamp, tripId: string, currency: string, rate: number): Promise<SettingReply | ReturnType<typeof writeError>> {
  if (!isStamp(stamp)) return { error: OLD_PAGE }
  if (!(rate > 0)) return { error: '匯率必須大於 0' }
  const supabase = await createClient()
  const { data, error } = await supabase.rpc('save_trip_rate', { ...stampParams(stamp), p_trip_id: tripId, p_currency: currency, p_rate: rate })
  if (error) return currencyError(error)
  revalidatePath(`/trips/${tripId}`)
  revalidatePath(`/trips/${tripId}/balance`)
  return settingReply<TripSettingsNow>(data, '匯率', ({ current }) => current.currency === currency
    ? `${rateReads(current)}。${howToGoOn('更新匯率', CLOSE)}`
    : { final: `${rateReads(current)}。你填的是 1 ${currency} 的匯率，沒有存。請關閉後重新打開「設定」。` })
}

/** Starts or switches a trip's foreign currency, with its rate. The database refuses to switch once there are expenses. */
export async function updateTripCurrencyAction(stamp: Stamp, tripId: string, currency: string, rate: number, button: string): Promise<SettingReply | ReturnType<typeof writeError>> {
  if (!isStamp(stamp)) return { error: OLD_PAGE }
  if (!(FOREIGN_CURRENCIES as readonly string[]).includes(currency)) return { error: '請選擇有效外幣' }
  if (!(rate > 0)) return { error: '匯率必須大於 0' }

  const supabase = await createClient()
  const { data, error } = await supabase.rpc('save_trip_currency', { ...stampParams(stamp), p_trip_id: tripId, p_currency: currency, p_rate: rate })
  if (error) return currencyError(error)
  revalidatePath(`/trips/${tripId}`)
  revalidatePath(`/trips/${tripId}/balance`)
  revalidatePath('/trips')
  return settingReply<TripSettingsNow>(data, '外幣或匯率', ({ current }) => current.has_expenses && current.currency && current.currency !== currency
    ? { final: `${rateReads(current)}，而且已經有費用，不能再換幣別。你填的沒有存。要改匯率的話，請關閉後重新打開「設定」。` }
    : `${rateReads(current)}。${howToGoOn(button, CLOSE)}`)
}

function currencyError(error: Parameters<typeof writeError>[0]) {
  if (error.message.includes('HAS_EXPENSES')) return { error: '已有費用，無法變更幣別' }
  if (error.message.includes('CURRENCY_CHANGED')) return { error: '帳本的外幣已經換了，這次沒有存。請關閉後重新打開「設定」。' }
  if (error.message.includes('INVALID_RATE')) return { error: '匯率太小，這次沒有存。最多到小數第 4 位。' }
  return writeError(error, error.message.includes('NOT_MEMBER') ? '帳本已經刪除，或你已經不在裡面，這次沒有存。' : NOT_SAVED)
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
