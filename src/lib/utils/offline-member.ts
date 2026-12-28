const MESSAGES: Record<string, string> = {
  NOT_MEMBER: '你不是此帳本成員',
  // only from a database without 0027 (frontend deployed first)
  NOT_OWNER: '只有帳本建立者可以刪除成員',
  INVALID_NAME: '名字需為 1–20 個字',
  TOO_MANY_OFFLINE: '每個帳本最多 20 位臨時成員',
}

/**
 * Maps an offline-member RPC error to display text. `name` is the name the
 * user typed (DUPLICATE_NAME) or the member's name (MEMBER_HAS_EXPENSES:<n>).
 */
export function offlineMemberErrorMessage(message: string, name: string): string {
  if (message.includes('DUPLICATE_NAME')) {
    return `帳本裡已經有「${name}」，請加上區別，例如「${name}（台中）」`
  }
  const busy = message.match(/MEMBER_HAS_EXPENSES:(\d+)/)
  if (busy) return `${name} 還有 ${busy[1]} 筆帳目，請先修改或刪除這些帳目`
  const key = Object.keys(MESSAGES).find(k => message.includes(k))
  return key ? MESSAGES[key] : message
}

const CLAIM_MESSAGES: Record<string, string> = {
  NO_ANSWER: '現在連不上，還沒有接手。請稍後再試一次。',
  // order matters: ALREADY_BOUND_ANOTHER contains ALREADY_BOUND
  ALREADY_BOUND_ANOTHER: '你在這個帳本已經綁定過另一位成員，一個帳號只能綁定一位',
  ALREADY_BOUND: '這位成員已經被綁定了',
  // before NOT_OWNER, which it contains: a site from before 0030 shows that text
  MERGE_NOT_OWNER: '你已經是這個帳本的成員，不能自己用連結合併帳目，請帳本建立者或管理者處理',
  INVALID_CLAIM: '連結已失效，請向帳本建立者或管理者要新的連結',
  INVALID_ACCOUNT: '這個帳號無法綁定成員',
  NOT_OWNER: '只有帳本建立者或管理者可以管理成員綁定',
  NOT_MEMBER: '你不是此帳本成員',
  MERGED_BINDING: '這次綁定是合併，無法自動解除',
  NOT_BOUND: '這位成員沒有綁定紀錄',
}

/** Maps a claim-link / unbind RPC error to display text. */
export function claimErrorMessage(message: string): string {
  const key = Object.keys(CLAIM_MESSAGES).find(k => message.includes(k))
  return key ? CLAIM_MESSAGES[key] : message
}
