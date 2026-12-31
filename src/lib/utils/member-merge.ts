import { formatAmount, formatTWD, waitingText } from '@/lib/utils/currency'
import { accessError, type AccessError } from '@/lib/utils/access'
import { OLD_PAGE } from '@/lib/utils/setting'
import type { Asked, MergeAmounts } from '@/lib/utils/merge-amounts'
import type { ApprovalStatus, Currency, ExpenseKind } from '@/types/database'

// Merging a 臨時成員 (offline member) into the account of the same person:
// what the RPCs of migration 0030 return, and how it reads on screen.
// Nothing here adds amounts up: the shares of an expense come from the database,
// what everybody is asked for from the balance page's calculation (merge-amounts.ts).

export type MergeChoice = 'resplit' | 'add'
/** Keyed by expense id */
export type MergeChoices = Record<string, MergeChoice>

export type MergeExpense = {
  expense_id: string
  title: string
  amount: number
  currency: Currency
  paid_by: string
  paid_at: string
  /** false = refused in the past, so it is in nobody's total */
  counted: boolean
  is_equal: boolean
  shares: { user_id: string; before: number; resplit: number; add: number }[]
}

/** What preview_member_merge returns, but for its exact nets per currency: nobody is asked for those. */
export type MergePreview = {
  version: string
  choices: MergeChoices
  expenses: MergeExpense[]
  settlements: {
    expense_id: string; amount: number; currency: Currency; from_user: string; to_user: string
    /** null when the repayment lost its receiver */
    status: ApprovalStatus | null
    /** Between the two: payer and receiver are one person after the merge */
    becomes_self: boolean
    becomes_locked: boolean
  }[]
  expense_count: number
}

/** The preview on screen: what the database says, and what everybody is asked for with this very ledger and rate. */
export type MergeReviewData = MergePreview & { amounts: MergeAmounts; exchangeRate: number | null }

/** What unbind_member returns. */
export type UndoResult =
  | { merged: false }
  | { merged: true; restored: number; changed: { expense_id: string; title: string }[]; deleted: number }

export type MergeError = { code: string; error: string; access?: AccessError['access'] }

const AMOUNTS_FAILED = '現在算不出合併後的金額，可能是網路不穩。請再試一次。'
const OUTCOME_UNKNOWN = '出了點問題，不確定有沒有完成。請檢查網路後再按一次，不會重複處理。'
export const LEDGER_CHANGED = '帳目或匯率剛剛有人改過，下面是最新的金額。請重新看過再按。'
/** Foreign money and no rate: what the merge does to it can be looked at, but nobody can know the amounts. */
export const RATE_MISSING = '這本帳的匯率沒有填好，合併後的金額不準，所以現在不能合併。請先到帳本的「設定」更新匯率，再回來合併。'

const MESSAGES: Record<string, string> = {
  NOT_MEMBER: '你已經不在這個帳本裡，不能處理成員。',
  NOT_OWNER: '只有帳本建立者或管理者可以處理成員，你現在沒有這個權限。',
  MEMBER_UNAVAILABLE: '這位臨時成員已經不在了，可能剛剛已經合併、被本人接手或刪除。請關閉後看最新的成員。',
  TARGET_UNAVAILABLE: '你選的人已經不在這個帳本裡。請關閉後重新選。',
  ALREADY_BOUND_ANOTHER: '你選的人已經接過另一位臨時成員的帳，一個帳號只能接一位。請選別人。',
  PREVIEW_OUTDATED: LEDGER_CHANGED,
  INVALID_CHOICES: LEDGER_CHANGED,
  RATE_MISSING,
  OLD_PAGE,
  TRY_AGAIN: '剛好有人同時在改帳，這次沒有完成，帳目都沒有動。請再按一次。',
  NOT_BOUND: '這位已經復原過了。請關閉後看最新的成員。',
  MERGED_BINDING: '這次合併比較早，當時沒有留下紀錄，所以不能復原。',
  TARGET_IS_MANAGER: '這位也是管理者，只有帳本建立者可以解除他的綁定。請找建立者處理。',
  TARGET_HAS_PENDING: '這位還有還款沒確認，現在解除會變成沒問過他就算數。請等他確認，或請帳本建立者解除。',
  OWNER_GONE: '不能解除。帳本建立者已經刪除帳號，解除後這位記的帳會沒有人能修改。',
}

/** Trying the same thing again cannot help: what is on screen no longer exists. */
const FINAL = new Set(['NOT_MEMBER', 'NOT_OWNER', 'MEMBER_UNAVAILABLE', 'TARGET_UNAVAILABLE', 'ALREADY_BOUND_ANOTHER', 'NOT_BOUND', 'MERGED_BINDING', 'TARGET_IS_MANAGER', 'TARGET_HAS_PENDING', 'OWNER_GONE'])
export const isFinalError = (code: string) => FINAL.has(code)
/**
 * Why a manager can't release (解除綁定) an account, before they try; null = go
 * ahead. unbind_member decides, in the same order. Never applies to the creator,
 * nor to undoing a merge.
 */
export function releaseBlock({ creatorGone, targetIsManager, self, hasPending }: {
  creatorGone: boolean; targetIsManager: boolean; self: boolean; hasPending: boolean
}): string | null {
  if (creatorGone) return MESSAGES.OWNER_GONE
  if (targetIsManager && !self) return MESSAGES.TARGET_IS_MANAGER
  if (!hasPending) return null
  return self ? '你還有還款沒確認。請先確認，再解除自己的綁定。' : MESSAGES.TARGET_HAS_PENDING
}

/** After a request that may have changed something: the page behind may be old. */
export const isStaleAfter = (code: string) => isFinalError(code) || code === 'UNKNOWN'

/**
 * Maps an RPC error to a code and display text. The whole message has to be a
 * known code: UNDO_LATER_MERGE_FIRST carries a member's name, which may contain
 * anything. `sent` = the request may have changed something before it failed.
 */
export function mergeError(error: { message?: string; code?: string } | null, sent: boolean): MergeError {
  const message = error?.message ?? ''
  const later = message.match(/^UNDO_LATER_MERGE_FIRST:([\s\S]*)$/)
  if (later) {
    return { code: 'UNDO_LATER_MERGE_FIRST', error: `要先復原比較晚合併的「${later[1]}」，再回來復原這一位。` }
  }
  const access = error && accessError(error)
  if (access) return { code: 'ACCESS', ...access }
  const code = error?.code === '40P01' ? 'TRY_AGAIN' : message
  if (Object.hasOwn(MESSAGES, code)) return { code, error: MESSAGES[code] }
  return { code: 'UNKNOWN', error: sent ? OUTCOME_UNKNOWN : AMOUNTS_FAILED }
}

/** 1234.5 TWD → NT$1,234.50, without a sign. */
export function moneyText(amount: number, currency: Currency): string {
  return currency === 'TWD' ? formatTWD(amount) : formatAmount(Math.abs(amount), currency)
}

/**
 * What the balance page asks of somebody: 要付 NT$300 / 要收 NT$300, and what of
 * it waits for a confirmation. People whose text stays the same are asked the
 * same, so everything that can differ has to be in here.
 */
export function askedText({ asked, left, sent, received, sentIn, receivedIn }: Asked): string {
  const money = (n: number) => moneyText(n, 'TWD')
  const waits = sent !== 0 || received !== 0
  const parts = [
    sent !== 0 && `付出的 ${waitingText({ pendingTWD: sent, pendingIn: sentIn })} 等確認`,
    received !== 0 && `收到的 ${waitingText({ pendingTWD: received, pendingIn: receivedIn })} 等確認`,
    left === null ? `${waits ? '' : '別人的還款'}確認後會重新計算`
      : left !== asked && (left !== 0 || !waits) && `還剩 ${money(left)}`,
  ].filter(Boolean)
  const main = asked === 0 ? '不用付也不用收' : `${asked < 0 ? '要付' : '要收'} ${money(asked)}`
  return parts.length > 0 ? `${main}（${parts.join('，')}）` : main
}

const nothing = ({ asked, left, sent, received }: Asked) => asked === 0 && !left && sent === 0 && received === 0

export type PersonChange = {
  userId: string
  before: string
  after: string
  /** Below 0 = to pay */
  askedAfter: number
  /** Had nothing to pay or collect, and now has */
  reopened: boolean
}

export type MergeSummary = {
  changes: PersonChange[]
  /** How many of the other people are asked for exactly the same */
  unchanged: number
  /** What the placeholder had to pay or collect, now on the account; null = nothing */
  absorbed: string | null
}

/** Sorts people into "changes" and "stays the same", by what they would read. */
export function summarizeAmounts({ people, absorbed }: MergeAmounts): MergeSummary {
  const changes = people
    .map(({ userId, before, after }) => ({
      userId, before: askedText(before), after: askedText(after), askedAfter: after.asked,
      reopened: nothing(before) && after.asked !== 0,
    }))
    .filter(p => p.before !== p.after)
  return { changes, unchanged: people.length - changes.length, absorbed: nothing(absorbed) ? null : askedText(absorbed) }
}

/**
 * What becomes of `count` repayments between the 臨時成員 and the account, once
 * both are `who`. Only a confirmed one is counted, so only that can cancel out;
 * that may still move others by NT$1, which the amounts above it show. The
 * others keep their state, and a waiting one keeps asking `who`. A state
 * this version does not know (null) gets no claim about the balance.
 */
export function selfRepaymentText(status: ApprovalStatus | null, count: number, who: string, offlineName: string): string {
  const between = `${who}和「${offlineName}」之間`
  switch (status) {
    case 'approved':
      return `${between}的 ${count} 筆還款，合併後會變成自己還自己，互相抵銷，也不能再刪除。原本是：`
    case 'pending':
      return `${between}有 ${count} 筆還款還沒確認，本來就沒算進來。合併後會變成自己還自己，還是會等${who}確認，但確不確認都不影響任何人的欠款。原本是：`
    case 'rejected':
      return `${between}有 ${count} 筆還款被拒絕過，本來就沒算進來，合併後也不影響任何人的欠款。原本是：`
    default:
      return `${between}有 ${count} 筆還款，合併後會變成自己還自己。原本是：`
  }
}

/**
 * A repayment whose payer and receiver are one member, which only a merge leaves
 * behind. By member id: two people can have the same name, and two ids that
 * could not be read are not the same person.
 */
export const isSelfRepayment = (from: string | null | undefined, to: string | null | undefined): boolean => !!from && from === to

/** The same for a whole record. One that lost its receiver is not to oneself. */
export const isToSelf = (r: { kind: ExpenseKind; paid_by: string; expense_splits: { user_id: string }[] }): boolean =>
  r.kind === 'settlement' && r.expense_splits.length > 0 && r.expense_splits.every(s => isSelfRepayment(r.paid_by, s.user_id))

/** Members who can neither answer nor delete anything: as far as was read, a deleted account or a 臨時成員. */
export const goneIds = (members: { id: string; offline_trip_id?: string | null; deleted_at?: string | null }[]): string[] =>
  members.filter(m => m.deleted_at || m.offline_trip_id).map(m => m.id)

/**
 * A repayment to oneself that waits for good: neither its receiver, the only one
 * to answer it, nor whoever recorded it, the only one to delete it, can still do
 * so. Anybody not known to be gone may.
 */
export const isStuckToSelf = (
  r: { kind: ExpenseKind; paid_by: string; created_by?: string; expense_splits: { user_id: string; approval_status: ApprovalStatus }[] },
  gone: string[],
): boolean => isToSelf(r) && r.expense_splits.every(s => s.approval_status === 'pending') && gone.includes(r.paid_by) && !!r.created_by && gone.includes(r.created_by)

const BECAME_SELF = '合併成員後變成自己還自己'
/** True in every state: confirmed it cancels itself out, waiting or refused it never counted. */
export const SELF_REPAYMENT = `${BECAME_SELF}，不影響欠款`

/** Next to a repayment to oneself. The original name is gone; a state this version does not know gets no claim. */
export function selfRepaymentNote(status: ApprovalStatus | null | undefined): string {
  switch (status) {
    case 'approved':
    case 'rejected':
      return SELF_REPAYMENT
    case 'pending':
      return `${BECAME_SELF}，確不確認都不影響欠款`
    default:
      return BECAME_SELF
  }
}

/** One choice in this expense's own amounts, e.g. 「王大明付 NT$134，另外 2 人各付 NT$133」. */
export function choiceText(
  expense: MergeExpense,
  choice: MergeChoice,
  { offlineId, userId, nameOf }: { offlineId: string; userId: string; nameOf: (id: string) => string },
): string {
  const money = (n: number) => moneyText(n, expense.currency)
  const account = expense.shares.find(s => s.user_id === userId)
  const offline = expense.shares.find(s => s.user_id === offlineId)
  const others = expense.shares.filter(s => s.user_id !== userId && s.user_id !== offlineId)
  if (!account || !offline) return ''

  if (choice === 'add') {
    const sum = `${nameOf(userId)}付 ${money(account.add)}（${money(account.before)} 加「${nameOf(offlineId)}」的 ${money(offline.before)}）`
    return others.length ? `${sum}，其他人不變` : sum
  }
  const byAmount = new Map<number, string[]>()
  for (const s of others) byAmount.set(s.resplit, [...(byAmount.get(s.resplit) ?? []), s.user_id])
  return [
    `${nameOf(userId)}付 ${money(account.resplit)}`,
    ...[...byAmount].map(([amount, ids]) => ids.length === 1
      ? `${nameOf(ids[0])}付 ${money(amount)}`
      : `另外 ${ids.length} 人各付 ${money(amount)}`),
  ].join('，')
}

/** Next to what is settled: these are still in the list of what waits. */
export const selfWaitingText = (count: number, mine: boolean): string =>
  `有 ${count} 筆自己還自己的還款${mine ? '等你確認' : '還沒確認'}，不影響欠款`
