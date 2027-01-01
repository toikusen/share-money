'use server'

import { inBackground } from '@/lib/background'
import { reportReceivedPayload } from '@/lib/notify'
import { sendPushToUsers } from '@/lib/push'
import { reportHandlers } from '@/lib/reports'
import { createClient } from '@/lib/supabase/server'
import type { AccessError } from '@/lib/utils/access'
import type { ReportKind } from '@/lib/utils/reports'
import { UNSURE, writeError } from '@/lib/utils/rpc-outcome'

const GONE = '找不到這項內容，可能已經刪除，或你已經不在這本帳本裡。檢舉沒有送出。'

/**
 * Reports what something in a ledger says now. The database takes that down
 * itself (send_report, 0039); the same `requestId` counts once. Whoever handles
 * reports gets a push, unless there is nothing new or they got one because of
 * the caller within the hour (`tell`).
 */
export async function sendReportAction(requestId: string, kind: ReportKind, tripId: string, targetId: string): Promise<{ success: true } | AccessError | ReturnType<typeof writeError>> {
  const supabase = await createClient()
  const { data, error } = await supabase.rpc('send_report', { p_request_id: requestId, p_kind: kind, p_trip_id: tripId, p_target_id: targetId })
  if (error) {
    const gone = error.message === 'NOT_MEMBER' || error.message === 'TARGET_UNAVAILABLE'
    if (error.message === 'OWN_CONTENT') return writeError(error, '這是你自己的內容，不能檢舉。')
    if (!gone) console.error('Failed to send a report', error.code)
    return writeError(error, gone ? GONE : '檢舉沒有送出，請稍後再試。')
  }
  const { status, tell } = (data ?? {}) as { status?: string; tell?: boolean }
  if (status !== 'received' && status !== 'updated' && status !== 'already') return { error: UNSURE, unsure: true }
  // It is kept by now: telling somebody must not turn it into a failure
  if (tell === true) inBackground(startedAt => sendPushToUsers(reportHandlers(), reportReceivedPayload(), startedAt))
  return { success: true }
}
