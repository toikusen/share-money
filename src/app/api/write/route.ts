import { saveAppleGrantAction } from '@/lib/actions/apple'
import { switchAvatarAction, uploadAvatarAction } from '@/lib/actions/avatars'
import { blockMemberAction, originalTextAction, showMemberAction, showReportedAction, unblockMemberAction } from '@/lib/actions/blocks'
import {
  confirmSettlementAction, createExpenseAction, createSettlementAction, deleteExpenseAction,
  rejectSettlementAction, updateExpenseAction, wasRecordedAction,
} from '@/lib/actions/expenses'
import {
  addOfflineMemberAction, claimMemberAction, createMemberClaimAction, joinLedgerAction, mergeOfflineMemberAction, previewMemberMergeAction,
  removeOfflineMemberAction, renameOfflineMemberAction, setTripManagerAction, unbindMemberAction,
} from '@/lib/actions/members'
import { deleteAccountAction, deletePaymentAccountAction, signOutAction, updateDisplayNameAction, upsertPaymentAccountAction } from '@/lib/actions/profile'
import { forgetDeviceAction, saveDeviceAction } from '@/lib/actions/push'
import { sendReportAction } from '@/lib/actions/reports'
import { createClient } from '@/lib/supabase/server'
import { getCaller } from '@/lib/supabase/caller'
import { NOT_ALLOWED } from '@/lib/utils/access'
import { answerApp, appMayWrite, appReply, isFromApp, preflight } from '@/lib/app-api'
import { createTripAction, deleteTripAction, updateExchangeRateAction, updateTripCurrencyAction, updateTripInfoAction } from '@/lib/actions/trips'

/** Everything the pages may write. Each one checks for itself who is asking. */
const WRITES = {
  createExpense: createExpenseAction,
  updateExpense: updateExpenseAction,
  deleteExpense: deleteExpenseAction,
  createSettlement: createSettlementAction,
  confirmSettlement: confirmSettlementAction,
  rejectSettlement: rejectSettlementAction,
  wasRecorded: wasRecordedAction,
  joinTrip: joinLedgerAction,
  claimMember: claimMemberAction,
  addOfflineMember: addOfflineMemberAction,
  renameOfflineMember: renameOfflineMemberAction,
  removeOfflineMember: removeOfflineMemberAction,
  createMemberClaim: createMemberClaimAction,
  previewMemberMerge: previewMemberMergeAction,
  mergeOfflineMember: mergeOfflineMemberAction,
  unbindMember: unbindMemberAction,
  setTripManager: setTripManagerAction,
  createTrip: createTripAction,
  updateTripInfo: updateTripInfoAction,
  updateExchangeRate: updateExchangeRateAction,
  updateTripCurrency: updateTripCurrencyAction,
  deleteTrip: deleteTripAction,
  updateDisplayName: updateDisplayNameAction,
  upsertPaymentAccount: upsertPaymentAccountAction,
  deletePaymentAccount: deletePaymentAccountAction,
  deleteAccount: deleteAccountAction,
  saveAppleGrant: saveAppleGrantAction,
  signOut: signOutAction,
  switchAvatar: switchAvatarAction,
  uploadAvatar: uploadAvatarAction,
  saveDevice: saveDeviceAction,
  forgetDevice: forgetDeviceAction,
  sendReport: sendReportAction,
  blockMember: blockMemberAction,
  unblockMember: unblockMemberAction,
  showMember: showMemberAction,
  showReported: showReportedAction,
  originalText: originalTextAction,
}
export type Writes = typeof WRITES

/** The largest thing sent is a photo of 100 KB (AVATAR_MAX_BYTES). */
const MAX_BYTES = 256 * 1024

/** The body, or null as soon as it turns out larger, whatever content-length says. */
async function readUpTo(request: Request, limit: number): Promise<Blob | null> {
  if (Number(request.headers.get('content-length')) > limit) return null
  const reader = request.body?.getReader()
  const parts: Uint8Array<ArrayBuffer>[] = []
  let size = 0
  for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
    size += part.value.byteLength
    if (size > limit) { void reader?.cancel().catch(() => {}); return null }
    parts.push(part.value)
  }
  return new Blob(parts)
}

/** The database says the same to somebody signed out and to somebody without the right. */
async function explainDenied(result: unknown): Promise<unknown> {
  if (typeof result !== 'object' || result === null || !('access' in result) || result.access !== 'denied') return result
  const caller = await getCaller(await createClient())
  if (caller.user) return { ...result, error: NOT_ALLOWED }
  return { ...result, error: caller.error, access: caller.signedOut ? 'login' : 'unknown' }
}

/**
 * One fixed address for every write (see lib/write.ts), instead of server
 * actions: those wait in line behind each other in the browser, cannot be given
 * up on, and change address with every deploy.
 *
 * The iPhone app sends its token instead of cookies and may do less, see lib/app-api.ts.
 */
export async function POST(request: Request): Promise<Response> {
  return isFromApp(request) ? answerApp(request, () => take(request, true)) : take(request, false)
}

export const OPTIONS = preflight('POST', 'authorization, x-write')

async function take(request: Request, fromApp: boolean): Promise<Response> {
  // Another site cannot send this header without asking first, and gets no answer.
  // The app is another site too; it proves itself with its token.
  const site = request.headers.get('sec-fetch-site')
  if (request.headers.get('x-write') !== '1' || (!fromApp && site && site !== 'same-origin')) return new Response(null, { status: 403 })

  const body = await readUpTo(request, MAX_BYTES)
  if (!body) return new Response(null, { status: 413 })
  const form = await new Response(body, { headers: { 'content-type': request.headers.get('content-type') ?? '' } }).formData()
  const name = String(form.get('$name'))
  if (!Object.hasOwn(WRITES, name)) return new Response(null, { status: 404 })
  if (fromApp && !appMayWrite(name as keyof Writes)) return appReply({ error: '這裡還不能做這件事，沒有變更。請到網站操作。' })
  const args: unknown[] = JSON.parse(String(form.get('$args')))
  if (form.has('$form')) args.push(form)
  const write = WRITES[name as keyof Writes] as (...args: unknown[]) => Promise<unknown>
  return Response.json({ result: await explainDenied(await write(...args)) }, { headers: { 'cache-control': 'no-store' } })
}
