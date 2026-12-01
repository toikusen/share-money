const MESSAGES: Record<string, string> = {
  NOT_MEMBER: '你不是此帳本成員',
  NOT_OWNER: '只有帳本建立者可以刪除成員',
  INVALID_NAME: '名字需為 1–20 個字',
  TOO_MANY_OFFLINE: '每個帳本最多 20 位未綁定成員',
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
