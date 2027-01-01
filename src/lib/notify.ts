// Pure helpers for push notifications: recipient selection and copy. No I/O.
import type { Currency } from '@/types/database'
import { formatAmount } from '@/lib/utils/currency'
import { needsRate } from '@/lib/utils/daily-spend'
import { isRejected } from '@/lib/utils/expenses'
import { isSelfRepayment, SELF_REPAYMENT, selfRepaymentNote } from '@/lib/utils/member-merge'
import { buildSettlementView, selfWaiting, type LedgerRecord } from '@/lib/utils/settlement-view'

export type NotificationPayload = { title: string; body: string; url: string }

/** One person's notice; nobody gets two for the same write. */
export type Notice = { to: string; payload: NotificationPayload }

/** An expense or a repayment as the functions of migration 0034 return it. */
export type NoticeRecord = LedgerRecord & { trip_id: string; created_by: string }

/** A whole trip, as it was right after a repayment was confirmed (0034). */
export type NoticeLedger = { name: string; foreign_currency: Currency | null; exchange_rate: number | null; records: LedgerRecord[] }

/** Two ends of the notice 全部結清, the same as on the balance page: the second while a repayment to oneself waits */
const ALL_DONE = '沒有未付或待確認的款項了'
const NOTHING_TO_PAY = '沒有未付的款項了'

const REPORT_BODY = '打開設定看看還有幾件沒處理。'

/**
 * What the iPhone app shows instead of the website's text, and the website to whoever
 * hides anything: no amounts and nothing that people typed, names included (App Store 4.5.4). By title, which is a fixed text.
 */
const APP_BODIES = new Map([
  ['你被加進一筆帳', '有一筆新的費用和你有關，已計入結算。'],
  ['費用有更動', '和你有關的一筆費用改過了，打開看看改了什麼。'],
  ['費用已刪除', '和你有關的一筆費用被刪除了。'],
  ['還款紀錄已刪除', '和你有關的一筆還款紀錄被刪除了。'],
  ['有還款等你確認', '有人記錄了給你的還款，請確認有沒有收到。'],
  ['還款已確認', '對方確認收到你的還款，已計入結算。'],
  ['還款被拒絕', '對方拒絕了一筆還款，請和對方確認。'],
  ['全部結清', `有一本帳${ALL_DONE}。`],
  ['成員已綁定', '有成員接手了臨時成員的帳，打開看看是不是本人。'],
  ['成員帳目已合併', '有成員的帳目合併了，你要付或要收的金額可能有變。'],
  ['成員合併已復原', '合併過的成員已經分開，你要付或要收的金額可能有變。'],
  ['有新的檢舉', REPORT_BODY],
])

export function appMessage({ title, body: text, url }: NotificationPayload): NotificationPayload {
  // The end is ours, whatever the ledger is called
  const body = text.endsWith(`」${NOTHING_TO_PAY}`) ? `有一本帳${NOTHING_TO_PAY}。` : APP_BODIES.get(title)
  return body ? { title, body, url } : { title: '帳本有更新', body: '打開看看有什麼變動。', url }
}

/** Who is in the trip now; `reachable` = has an account that is not deleted, `gone` = is known to have none (goneIds). */
export type NoticeMembers = Map<string, { name: string; reachable: boolean; gone?: boolean }>

/**
 * Who to push to: everyone in the splits except the person who recorded it
 * and offline members (they have no device).
 */
export function pushRecipients(
  splits: { user_id: string }[],
  creatorId: string,
  offlineIds: Iterable<string> = [],
): string[] {
  const skip = new Set([creatorId, ...offlineIds])
  return [...new Set(splits.map(s => s.user_id))].filter(id => !skip.has(id))
}

/** Information only: the expense already counts, there is nothing to confirm. */
export function expenseAddedPayload(expenseTitle: string, tripId: string): NotificationPayload {
  return { title: '你被加進一筆帳', body: `「${expenseTitle}」已計入結算`, url: `/trips/${tripId}` }
}

export function settlementConfirmedPayload(amountText: string, tripId: string): NotificationPayload {
  return { title: '還款已確認', body: `對方確認收到還款 ${amountText},已計入結算`, url: `/trips/${tripId}` }
}

export function settlementRejectedPayload(amountText: string, tripId: string): NotificationPayload {
  return { title: '還款被拒絕', body: `對方拒絕了還款 ${amountText},請和對方確認後刪除並重新記錄`, url: `/trips/${tripId}` }
}

export function settlementRecordedPayload(payerName: string, amountText: string): NotificationPayload {
  return { title: '有還款等你確認', body: `${payerName} 記錄了還款 ${amountText},請確認`, url: '/review' }
}

/** To the other members: an offline member's records moved to an account (picked on joining, claim link, or merged by the creator or a manager). */
export function memberBoundPayload(userName: string, offlineName: string, merged: boolean, tripId: string): NotificationPayload {
  return {
    title: merged ? '成員帳目已合併' : '成員已綁定',
    body: merged ? `「${offlineName}」和 ${userName} 是同一個人，帳目已經合併，你要付或要收的金額可能有變` : `${userName} 接手了「${offlineName}」的帳。如果不是本人，請帳本建立者或管理者解除綁定`,
    url: `/trips/${tripId}`,
  }
}

/** To whoever handles reports: nothing about who, where or what. */
export const reportReceivedPayload = (): NotificationPayload => ({ title: '有新的檢舉', body: REPORT_BODY, url: '/settings' })

/** To the other members: the creator or a manager undid a merge. */
export function memberUndonePayload(userName: string, tripId: string): NotificationPayload {
  return {
    title: '成員合併已復原',
    body: `合併到 ${userName} 的臨時成員已經分開，你要付或要收的金額可能有變`,
    url: `/trips/${tripId}`,
  }
}

const shareOf = (record: NoticeRecord, userId: string): number =>
  record.expense_splits.find(s => s.user_id === userId)?.amount ?? 0

/** The payer and everybody with a share; a share of 0 takes no part. */
const involved = (record: NoticeRecord): string[] =>
  [record.paid_by, ...record.expense_splits.filter(s => s.amount > 0).map(s => s.user_id)]

/** Each of `userIds` once, without the one who did it, 臨時成員, deleted accounts and anyone not in the trip. */
const reachable = (userIds: string[], actorId: string, members: NoticeMembers): string[] =>
  [...new Set(userIds)].filter(id => id !== actorId && members.get(id)?.reachable)

const nameFor = (reader: string, members: NoticeMembers) => (id: string): string =>
  id === reader ? '你' : members.get(id)?.name ?? '成員'

/**
 * To whoever paid or shared an expense before it was changed, or does now.
 * Empty when no money moved: only its name, note or time differ, or nothing.
 */
export function expenseChangedNotices(actorId: string, before: NoticeRecord, after: NoticeRecord, members: NoticeMembers): Notice[] {
  const totalChanged = before.amount !== after.amount || before.currency !== after.currency
  const payerChanged = before.paid_by !== after.paid_by
  const everyone = [...involved(before), ...involved(after)]
  if (!totalChanged && !payerChanged && everyone.every(id => shareOf(before, id) === shareOf(after, id))) return []

  return reachable(everyone, actorId, members).map(to => {
    const name = nameFor(to, members)
    const [had, has] = [shareOf(before, to), shareOf(after, to)]
    const [hadText, hasText] = [formatAmount(had, before.currency), formatAmount(has, after.currency)]
    const parts = [
      totalChanged && `總額從 ${formatAmount(before.amount, before.currency)} 改成 ${formatAmount(after.amount, after.currency)}`,
      payerChanged && `付款人從 ${name(before.paid_by)} 改成 ${name(after.paid_by)}`,
      had > 0 && has === 0 && `你不用再分攤這筆（原本 ${hadText}）`,
      had === 0 && has > 0 && `你被加進這筆，要分攤 ${hasText}`,
      had > 0 && has > 0 && hadText !== hasText && `你的分攤從 ${hadText} 改成 ${hasText}`,
    ].filter(Boolean)
    const renamed = before.title === after.title ? '' : `（現在叫「${after.title}」）`
    return {
      to,
      payload: {
        title: '費用有更動',
        body: `${name(actorId)} 改了「${before.title}」${renamed}：${parts.join('，') || '其他人的分攤有調整'}`,
        url: `/trips/${after.trip_id}`,
      },
    }
  })
}

/**
 * To whoever paid or shared a deleted expense, or is a side of a deleted
 * repayment. Empty for a refused one: it never counted.
 */
export function recordDeletedNotices(actorId: string, record: NoticeRecord, members: NoticeMembers): Notice[] {
  if (isRejected(record.expense_splits)) return []
  const amount = formatAmount(record.amount, record.currency)
  const url = `/trips/${record.trip_id}`

  return reachable(involved(record), actorId, members).map(to => {
    const name = nameFor(to, members)
    if (record.kind === 'settlement') {
      const [receiver] = record.expense_splits
      const waiting = receiver?.approval_status === 'pending'
      if (isSelfRepayment(record.paid_by, receiver?.user_id)) {
        return { to, payload: { title: '還款紀錄已刪除', body: `${name(actorId)} 刪除了你的一筆還款 ${amount}${waiting ? '，不用再確認' : ''}。這筆在${waiting ? SELF_REPAYMENT : selfRepaymentNote(receiver?.approval_status)}`, url } }
      }
      const effect = waiting ? '不用再確認' : '已不計入結算'
      return { to, payload: { title: '還款紀錄已刪除', body: `${name(actorId)} 刪除了 ${name(record.paid_by)} 還給 ${name(receiver?.user_id)} 的還款 ${amount}，${effect}`, url } }
    }
    const share = shareOf(record, to)
    const mine = share > 0 ? `。你原本分攤 ${formatAmount(share, record.currency)}` : ''
    return { to, payload: { title: '費用已刪除', body: `${name(actorId)} 刪除了「${record.title}」${amount}，已不計入結算${mine}`, url } }
  })
}

/**
 * To every other account in the trip when `record`, a repayment that just
 * counted, left nothing to pay and nothing waiting; null when something is left, or
 * when that cannot be known: foreign amounts without a rate.
 * Whoever recorded it reads here that it was confirmed, instead of in a notice
 * of its own.
 */
export function allSettledNotices(actorId: string, record: NoticeRecord, ledger: NoticeLedger, members: NoticeMembers): Notice[] | null {
  if (needsRate(ledger.records, ledger.exchange_rate)) return null
  const { status, payments } = buildSettlementView({
    records: ledger.records, memberIds: [...members.keys()], meId: actorId,
    foreignCurrency: ledger.foreign_currency, exchangeRate: ledger.exchange_rate,
    gone: [...members].filter(([, m]) => m.gone).map(([id]) => id),
  })
  if (status !== 'allSettled') return null

  const { mine, others } = selfWaiting(payments, actorId)
  const settled = `「${ledger.name}」${mine + others > 0 ? NOTHING_TO_PAY : ALL_DONE}`
  return reachable([...members.keys()], actorId, members).map(to => ({
    to,
    payload: {
      title: '全部結清',
      body: to === record.created_by ? `對方確認收到還款 ${formatAmount(record.amount, record.currency)}，${settled}` : settled,
      url: `/trips/${record.trip_id}`,
    },
  }))
}
