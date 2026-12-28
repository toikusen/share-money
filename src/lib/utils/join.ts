export type JoinCandidate = { offline_id: string; member_name: string; expense_count: number }

/** What /join/[token] shows. */
export type JoinView =
  /** Plain join, the only view for a ledger without 臨時成員. */
  | { kind: 'join'; notice: string | null; canPick: boolean }
  /** 「你是裡面的哪一位？」 */
  | { kind: 'pick'; notice: string | null; candidates: JoinCandidate[] }
  | { kind: 'confirm'; candidate: JoinCandidate }

const MESSAGES: Record<string, string> = {
  MEMBER_UNAVAILABLE: '這位剛剛被別人選走，或已經從帳本移除了。',
  ALREADY_MEMBER: '你已經在這本帳本裡了。',
  REBIND_BLOCKED: '你和這位的綁定被解除過。如果真的是你，請向帳本建立者或管理者要你的專屬連結。',
  INVALID_ACCOUNT: '這個帳號不能加入，請重新登入再試一次。',
}

/** Maps a join error code to display text; the code comes from the URL, so it is never echoed. */
export function joinErrorMessage(code: string): string {
  return Object.hasOwn(MESSAGES, code) ? MESSAGES[code] : '剛剛沒有加入成功，請再試一次。'
}

/**
 * Picks the view from the candidates (peek_trip_invite) and the URL:
 * `as` = the picked id, or 'new' for 「都不是」; `error` = why the last try failed.
 */
export function joinView(candidates: JoinCandidate[], as?: string, error?: string): JoinView {
  const picked = candidates.find(c => c.offline_id === as)
  const stale = !!as && as !== 'new' && !picked
  const notice = error ? joinErrorMessage(error) : stale ? MESSAGES.MEMBER_UNAVAILABLE : null

  if (candidates.length === 0 || as === 'new') return { kind: 'join', notice, canPick: candidates.length > 0 }
  if (picked && !error) return { kind: 'confirm', candidate: picked }
  return { kind: 'pick', notice, candidates }
}

/**
 * Reads the peek_trip_invite result. 'failed' must not fall back to a plain
 * join: that would silently add the person a second time.
 */
export function peekOutcome(error: { message: string; code?: string } | null): 'ok' | 'invalid' | 'unsupported' | 'failed' {
  if (!error) return 'ok'
  // 22P02: the token in the URL is not a uuid
  if (error.message.includes('INVALID_TOKEN') || error.code === '22P02') return 'invalid'
  // the site was deployed before migration 0029: keep the join flow of that database
  if (error.code === 'PGRST202' || error.code === '42883') {
    console.error('peek_trip_invite is missing: run migration 0029', error)
    return 'unsupported'
  }
  return 'failed'
}
