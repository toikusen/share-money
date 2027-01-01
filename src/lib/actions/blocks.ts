'use server'

import { inBackground } from '@/lib/background'
import { reportReceivedPayload } from '@/lib/notify'
import { sendPushToUsers } from '@/lib/push'
import { reportHandlers } from '@/lib/reports'
import { createClient } from '@/lib/supabase/server'
import type { AccessError } from '@/lib/utils/access'
import type { ReportKind } from '@/lib/utils/reports'
import { UNSURE, writeError } from '@/lib/utils/rpc-outcome'

type Refused = AccessError | ReturnType<typeof writeError>

/** Blocks somebody in this ledger and reports them, all or nothing (block_member, 0040). Sent again it counts once. */
export async function blockMemberAction(requestId: string, tripId: string, userId: string): Promise<{ success: true } | Refused> {
  const supabase = await createClient()
  const { data, error } = await supabase.rpc('block_member', { p_request_id: requestId, p_trip_id: tripId, p_user_id: userId })
  if (error) {
    const gone = error.message === 'NOT_MEMBER' || error.message === 'TARGET_UNAVAILABLE'
    if (!gone) console.error('Failed to block a member', error.code)
    return writeError(error, gone ? '這位已經不在這本帳本裡，或你已經不在了。沒有封鎖。' : '沒有封鎖成功，請稍後再試。')
  }
  const { status, tell } = (data ?? {}) as { status?: string; tell?: boolean }
  if (status !== 'received' && status !== 'updated' && status !== 'already') return { error: UNSURE, unsure: true }
  if (tell === true) inBackground(startedAt => sendPushToUsers(reportHandlers(), reportReceivedPayload(), startedAt))
  return { success: true }
}

export async function unblockMemberAction(userId: string): Promise<{ success: true } | Refused> {
  const supabase = await createClient()
  const { error } = await supabase.rpc('unblock_member', { p_user_id: userId })
  if (!error) return { success: true }
  console.error('Failed to unblock a member', error.code)
  return writeError(error, '沒有改成功，請稍後再試。')
}

/** 「不再收起」, of somebody who was only reported. Blocked since then: they stay blocked, and the page that is read again says so. */
export async function showMemberAction(userId: string): Promise<{ success: true } | Refused> {
  const supabase = await createClient()
  const { error } = await supabase.rpc('show_member', { p_user_id: userId })
  if (!error) return { success: true }
  console.error('Failed to show a member', error.code)
  return writeError(error, '沒有改成功，請稍後再試。')
}

/** 「全部不再收起」: everything the caller reported. Whom they blocked stays blocked. */
export async function showReportedAction(): Promise<{ success: true } | Refused> {
  const supabase = await createClient()
  const { error } = await supabase.rpc('show_reported')
  if (!error) return { success: true }
  console.error('Failed to show what was reported', error.code)
  return writeError(error, '沒有改成功，請稍後再試。')
}

/** What original_text may answer, in the order it is read in */
const LABELS: Record<string, string> = {
  name: '名字', title: '費用名稱', note: '備註', old_name: '原本的名字', offline_name: '臨時成員',
  title_before: '原本的費用名稱', title_after: '改成', note_before: '原本的備註', note_after: '備註改成', changed: '有改過的費用',
}

/** 「看原文」: one thing that is hidden from the caller. Changes nothing. `tripId` null: somebody they blocked, from the settings. */
export async function originalTextAction(kind: ReportKind, tripId: string | null, targetId: string): Promise<{ lines: { label: string; text: string }[] } | Refused> {
  const supabase = await createClient()
  const { data, error } = await supabase.rpc('original_text', { p_kind: kind, p_trip_id: tripId, p_target_id: targetId })
  if (error) {
    console.error('Failed to load what is hidden', error.code)
    return { error: '現在讀不到原文，請稍後再試。' }
  }
  const content = (data ?? {}) as Record<string, unknown>
  const lines = Object.entries(LABELS).flatMap(([key, label]) => {
    const value = content[key]
    const text = Array.isArray(value) ? value.join('、') : value
    return typeof text === 'string' && text ? [{ label: key === 'name' && kind === 'trip' ? '帳本名稱' : label, text }] : []
  })
  return lines.length > 0 ? { lines } : { error: '找不到這項內容，可能已經刪除，或你已經不在這本帳本裡。' }
}
