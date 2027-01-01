import type { Writes } from '@/app/api/write/route'
import { asAppCaller, readCaller } from '@/lib/supabase/app-caller'
import { NO_ANSWER, SIGN_IN } from '@/lib/utils/access'
import { UNSURE } from '@/lib/utils/rpc-outcome'

/** Where the pages inside the iPhone app come from. Compared as it is: no other spelling, no wildcard. */
const APP_ORIGIN = 'capacitor://localhost'

/**
 * Which writes the app may ask for. A write that is not listed does not compile.
 * `open`: its screens or its notices need it. `never`: bank accounts stay out of the app
 * (App Store 5.1.1(ix)), so do photos (1.2), and it ends its own login, there is none here to end.
 */
const APP_WRITES: Record<keyof Writes, 'open' | 'never'> = {
  createExpense: 'open',
  updateExpense: 'open',
  deleteExpense: 'open',
  wasRecorded: 'open',
  createSettlement: 'open',
  confirmSettlement: 'open',
  rejectSettlement: 'open',
  createTrip: 'open',
  joinTrip: 'open',
  claimMember: 'open',
  updateDisplayName: 'open',
  switchAvatar: 'never',
  uploadAvatar: 'never',
  deleteAccount: 'open',
  saveAppleGrant: 'open',
  saveDevice: 'open',
  forgetDevice: 'open',
  upsertPaymentAccount: 'never',
  deletePaymentAccount: 'never',
  signOut: 'never',
  addOfflineMember: 'open',
  renameOfflineMember: 'open',
  removeOfflineMember: 'open',
  createMemberClaim: 'open',
  previewMemberMerge: 'open',
  mergeOfflineMember: 'open',
  unbindMember: 'open',
  setTripManager: 'open',
  updateTripInfo: 'open',
  updateExchangeRate: 'open',
  updateTripCurrency: 'open',
  deleteTrip: 'open',
  sendReport: 'open',
  blockMember: 'open',
  unblockMember: 'open',
  showMember: 'open',
  showReported: 'open',
  originalText: 'open',
}
export const appMayWrite = (name: keyof Writes): boolean => APP_WRITES[name] === 'open'

/**
 * Any Authorization header, however odd, or a page of the app: such a request is
 * never answered by its cookies. The origin counts as well because the Workers
 * runtime drops an empty Authorization header before it gets here.
 */
export const isFromApp = (request: Request): boolean => request.headers.has('authorization') || fromAppOrigin(request)

export const LEDGER_GONE = '找不到這本帳本，可能已經刪除，或你已經不在裡面。'

const isRead = (request: Request) => request.method === 'GET' || request.method === 'HEAD'
const TRY_LATER = '現在連不上，請稍後再試。'

const fromAppOrigin = (request: Request) => request.headers.get('origin') === APP_ORIGIN

/** An answer for the app; what it says is always under `result`, also when refused. */
export const appReply = (result: unknown, status = 200): Response =>
  Response.json({ result }, { status, headers: { 'cache-control': 'no-store' } })

/** OPTIONS of an address the app uses. Every other origin only hears which methods exist, as before. */
export const preflight = (method: 'GET' | 'POST', headers: string) => (request: Request): Response => new Response(null, {
  status: 204,
  headers: {
    allow: method === 'GET' ? 'GET, HEAD, OPTIONS' : 'OPTIONS, POST',
    vary: 'Origin',
    ...(fromAppOrigin(request) && {
      'access-control-allow-origin': APP_ORIGIN,
      'access-control-allow-methods': method,
      'access-control-allow-headers': headers,
    }),
  },
})

/** Answers as the owner of the token, or refuses. Cookies are not read in either case. */
export async function answerApp(request: Request, answer: () => Promise<Response>): Promise<Response> {
  const response = await decide(request, answer).catch((err: unknown) => {
    console.error('Failed to answer the app', err)
    return appReply(isRead(request) ? { error: TRY_LATER } : { error: UNSURE, unsure: true }, 500)
  })
  response.headers.append('vary', 'Origin, Authorization')
  if (fromAppOrigin(request)) response.headers.set('access-control-allow-origin', APP_ORIGIN)
  return response
}

async function decide(request: Request, answer: () => Promise<Response>): Promise<Response> {
  const caller = await readCaller(request.headers.get('authorization') ?? '')
  if (!('refused' in caller)) return asAppCaller(caller, answer)
  const access = caller.refused
  // lib/write.ts takes every status but 200 for "may have been saved". Nothing was.
  if (!isRead(request)) return appReply({ error: access === 'login' ? SIGN_IN : NO_ANSWER, access })
  return access === 'login' ? appReply({ error: '登入已經失效，請重新登入。', access }, 401) : appReply({ error: TRY_LATER, access }, 503)
}
