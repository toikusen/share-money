const RPC_ERROR_MESSAGES: Record<string, string> = {
  NOT_MEMBER: '你不是此帳本成員',
  NOT_OWNER: '只有建立者可以編輯或刪除此費用',
  PAID_BY_NOT_MEMBER: '付款人已經不在帳本成員裡（可能剛有人加入並接手他的帳），請重新整理',
  SPLIT_USER_NOT_MEMBER: '有分擔成員已經不在帳本成員裡（可能剛有人加入並接手他的帳），請重新整理',
  SPLIT_SUM_MISMATCH: '分擔金額總和不等於費用金額',
  SPLIT_NOT_INTEGER: '此幣別金額必須為整數',
  INVALID_CURRENCY: '幣別與此帳本不符',
  PAID_AT_REQUIRED: '請選擇付款時間',
  EXPENSE_REJECTED: '這筆還款已被拒絕,請對方刪除後重新記錄',
  EXPENSE_APPROVAL_REMOVED: '費用不再需要審核,已直接計入結算,請重新整理',
  SETTLE_SELF: '不能還款給自己',
  INVALID_AMOUNT: '金額無效',
  SETTLEMENT_NOT_EDITABLE: '還款紀錄不可編輯,請刪除後重新記錄',
  SETTLEMENT_CONFIRMED: '對方已確認收款,此還款紀錄無法刪除',
  SETTLE_OFFLINE_BOTH: '還款雙方不能都是臨時成員',
  SETTLE_NOT_PARTY: '只能記錄自己付出或收到的還款',
}

// Longest first: PAID_BY_NOT_MEMBER and SPLIT_USER_NOT_MEMBER contain NOT_MEMBER.
const RPC_ERROR_CODES = Object.keys(RPC_ERROR_MESSAGES).sort((a, b) => b.length - a.length)

const MEMBER_FKEYS = ['expense_splits_user_id_fkey', 'expenses_paid_by_fkey']
const MEMBER_DELETED = '這位成員已被刪除，請重新整理'

/**
 * Maps an expense / settlement RPC error to display text. Known codes raised
 * by the RPCs win; anything else passes through unchanged.
 */
export function mapRpcError(error: { message: string; code?: string }): string {
  const { message } = error
  // foreign_key_violation on a member column: a 臨時成員 was deleted between
  // the RPC's membership check and its insert (an earlier delete is caught by
  // the check itself: PAID_BY_NOT_MEMBER / SPLIT_USER_NOT_MEMBER).
  if (error.code === '23503' && MEMBER_FKEYS.some(k => message.includes(k))) return MEMBER_DELETED
  const key = RPC_ERROR_CODES.find(k => message.includes(k))
  return key ? RPC_ERROR_MESSAGES[key] : message
}
