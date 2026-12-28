import { switchAvatarAction, uploadAvatarAction } from '@/lib/actions/avatars'
import {
  confirmSettlementAction, createExpenseAction, createSettlementAction, deleteExpenseAction,
  rejectSettlementAction, updateExpenseAction, wasRecordedAction,
} from '@/lib/actions/expenses'
import {
  addOfflineMemberAction, createMemberClaimAction, mergeOfflineMemberAction, previewMemberMergeAction,
  removeOfflineMemberAction, renameOfflineMemberAction, setTripManagerAction, unbindMemberAction,
} from '@/lib/actions/members'
import { deleteAccountAction, deletePaymentAccountAction, signOutAction, updateDisplayNameAction, upsertPaymentAccountAction } from '@/lib/actions/profile'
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
  signOut: signOutAction,
  switchAvatar: switchAvatarAction,
  uploadAvatar: uploadAvatarAction,
}
export type Writes = typeof WRITES

/**
 * One fixed address for every write (see lib/write.ts), instead of server
 * actions: those wait in line behind each other in the browser, cannot be given
 * up on, and change address with every deploy.
 */
export async function POST(request: Request): Promise<Response> {
  // Another site cannot send this header without asking first, and gets no answer.
  const site = request.headers.get('sec-fetch-site')
  if (request.headers.get('x-write') !== '1' || (site && site !== 'same-origin')) return new Response(null, { status: 403 })

  const form = await request.formData()
  const name = String(form.get('$name'))
  if (!Object.hasOwn(WRITES, name)) return new Response(null, { status: 404 })
  const args: unknown[] = JSON.parse(String(form.get('$args')))
  if (form.has('$form')) args.push(form)
  const write = WRITES[name as keyof Writes] as (...args: unknown[]) => Promise<unknown>
  return Response.json({ result: await write(...args) }, { headers: { 'cache-control': 'no-store' } })
}
