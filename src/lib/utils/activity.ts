import { formatAmount } from '@/lib/utils/currency'
import { formatExpenseDateTime } from '@/lib/utils/datetime'
import { isSelfRepayment, SELF_REPAYMENT } from '@/lib/utils/member-merge'
import type { ActivityEvent, Currency, ExpenseDiff } from '@/types/database'

/**
 * Renders an activity log event as a display sentence,
 * e.g. 「小華 編輯了『晚餐』：金額從 ¥1,200 改為 ¥1,500」.
 */
export function formatActivityText(
  event: ActivityEvent,
  actorName: string,
  nameOf: (userId: string) => string,
  /** Needed to tell "X paid back" apart from "X recorded that 媽媽 paid back". */
  actorId?: string,
): string {
  // Settlement payer when someone other than the actor paid (offline member, 0024+).
  const otherPayer = (fromUser?: string) => (fromUser && fromUser !== actorId ? fromUser : null)
  // One member on both sides since a merge. Whoever confirms or refuses is the receiver.
  const selfText = (verb: string, { amount, currency }: { amount: number; currency: Currency }, whose = '') =>
    `${actorName} ${verb}了${whose}一筆還款 ${formatAmount(amount, currency)}，${SELF_REPAYMENT}`
  switch (event.action) {
    case 'trip.created':
      return `${actorName} 建立了帳本`
    case 'member.joined':
      return `${actorName} 加入了帳本`
    case 'trip.rate_updated':
      return `${actorName} 將匯率從 ${event.details.old_rate} 改為 ${event.details.new_rate}`
    case 'expense.created':
      return `${actorName} 新增了『${event.details.title}』 ${formatAmount(event.details.amount, event.details.currency)}`
    case 'expense.deleted':
      return `${actorName} 刪除了『${event.details.title}』 ${formatAmount(event.details.amount, event.details.currency)}`
    case 'expense.approved':
      return `${actorName} 確認了『${event.details.title}』 ${formatAmount(event.details.amount, event.details.currency)}`
    case 'expense.rejected':
      return `${actorName} 拒絕了『${event.details.title}』 ${formatAmount(event.details.amount, event.details.currency)}`
    case 'expense.updated':
      return `${actorName} 編輯了『${event.details.title}』：${expenseChanges(event.details.old, event.details.new, nameOf).join('、')}`
    case 'settlement.created': {
      const payer = otherPayer(event.details.from_user)
      if (isSelfRepayment(event.details.from_user, event.details.to_user)) return selfText('記錄', event.details, payer ? ` ${nameOf(payer)} 的` : '')
      if (payer) return `${actorName} 記錄了 ${nameOf(payer)} 還款 ${formatAmount(event.details.amount, event.details.currency)} 給 ${nameOf(event.details.to_user)}`
      return `${actorName} 記錄了還款 ${formatAmount(event.details.amount, event.details.currency)} 給 ${nameOf(event.details.to_user)}`
    }
    case 'settlement.confirmed':
      if (isSelfRepayment(event.details.from_user, actorId)) return selfText('確認', event.details)
      return `${actorName} 確認了 ${nameOf(event.details.from_user)} 的還款 ${formatAmount(event.details.amount, event.details.currency)}`
    case 'settlement.rejected':
      if (isSelfRepayment(event.details.from_user, actorId)) return selfText('拒絕', event.details)
      return `${actorName} 拒絕了 ${nameOf(event.details.from_user)} 的還款 ${formatAmount(event.details.amount, event.details.currency)}`
    case 'settlement.deleted': {
      const payer = otherPayer(event.details.from_user)
      if (isSelfRepayment(event.details.from_user, event.details.to_user)) return selfText('刪除', event.details, payer ? ` ${nameOf(payer)} 的` : '')
      if (payer) return `${actorName} 刪除了 ${nameOf(payer)} 給 ${nameOf(event.details.to_user)} 的還款 ${formatAmount(event.details.amount, event.details.currency)}`
      return `${actorName} 刪除了給 ${nameOf(event.details.to_user)} 的還款 ${formatAmount(event.details.amount, event.details.currency)}`
    }
    case 'member.added_offline':
      return `${actorName} 新增了臨時成員「${event.details.name}」`
    case 'member.renamed_offline':
      return `${actorName} 將「${event.details.old_name}」改名為「${event.details.name}」`
    case 'member.removed_offline':
      return `${actorName} 刪除了臨時成員「${event.details.name}」`
    case 'member.bound': {
      const { offline_name, user_id, merged } = event.details
      if (!merged) return `${actorName} 綁定為「${offline_name}」`
      // Before 0030 people merged into themselves; a creator or manager still can.
      return actorId === undefined || user_id === actorId
        ? `${actorName} 合併了「${offline_name}」的帳目`
        : `${actorName} 把「${offline_name}」的帳目合併到 ${nameOf(user_id)}`
    }
    case 'member.manager_added':
      return `${actorName} 把 ${nameOf(event.details.user_id)} 設為管理者`
    case 'member.manager_removed':
      return `${actorName} 取消了 ${nameOf(event.details.user_id)} 的管理者身分`
    case 'member.unbound': {
      const { offline_name, user_id, merged, changed = [], deleted = 0 } = event.details
      if (!merged) return `${actorName} 解除了「${offline_name}」的綁定`
      return [
        `${actorName} 復原了合併，「${offline_name}」和 ${user_id === actorId ? '自己' : nameOf(user_id)} 分開記帳`,
        changed.length > 0 && `${changed.length} 筆改過的帳沒有動：${changed.map(c => `『${c.title}』`).join('、')}`,
        deleted > 0 && `${deleted} 筆已經刪除`,
      ].filter(Boolean).join('；')
    }
  }
}

function expenseChanges(
  prev: ExpenseDiff,
  next: ExpenseDiff,
  nameOf: (userId: string) => string,
): string[] {
  const parts: string[] = []
  // The SQL writer guarantees prev and next carry the same keys,
  // and amount always travels with currency.
  if (prev.title !== undefined)
    parts.push(`名稱從『${prev.title}』改為『${next.title}』`)
  if (prev.amount !== undefined)
    parts.push(`金額從 ${formatAmount(prev.amount, prev.currency!)} 改為 ${formatAmount(next.amount!, next.currency!)}`)
  if (prev.paid_by !== undefined)
    parts.push(`付款人從 ${nameOf(prev.paid_by)} 改為 ${nameOf(next.paid_by!)}`)
  if (prev.paid_at !== undefined)
    parts.push(`付款時間從 ${formatExpenseDateTime(prev.paid_at)} 改為 ${formatExpenseDateTime(next.paid_at!)}`)
  if (prev.note !== undefined)
    parts.push(next.note ? '更新了備註' : '移除了備註')
  if (prev.splits !== undefined)
    parts.push('調整了分擔方式')
  return parts
}
