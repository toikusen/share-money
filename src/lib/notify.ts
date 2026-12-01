// Pure helpers for push notifications: recipient selection and copy. No I/O.

export type NotificationPayload = { title: string; body: string; url: string }

/**
 * Splitters who must approve = everyone in the splits except the creator and
 * offline members (their splits are auto-approved and they have no device).
 */
export function pendingRecipients(
  splits: { user_id: string }[],
  creatorId: string,
  offlineIds: Iterable<string> = [],
): string[] {
  const skip = new Set([creatorId, ...offlineIds])
  return [...new Set(splits.map(s => s.user_id))].filter(id => !skip.has(id))
}

export function approvalNeededPayload(expenseTitle: string): NotificationPayload {
  return { title: '有費用等你審核', body: expenseTitle, url: '/review' }
}

export function rejectedPayload(expenseTitle: string, tripId: string): NotificationPayload {
  return { title: '費用被退回', body: `「${expenseTitle}」被退回,請修改後重新送審`, url: `/trips/${tripId}` }
}

export function approvedPayload(expenseTitle: string, tripId: string): NotificationPayload {
  return { title: '費用已全員通過', body: `「${expenseTitle}」已正式計入結算`, url: `/trips/${tripId}` }
}

export function settlementRecordedPayload(payerName: string, amountText: string): NotificationPayload {
  return { title: '有還款等你確認', body: `${payerName} 記錄了還款 ${amountText},請確認`, url: '/review' }
}

/** To the trip creator: someone took over an offline member through a claim link. */
export function memberBoundPayload(userName: string, offlineName: string, merged: boolean, tripId: string): NotificationPayload {
  return {
    title: merged ? '成員帳目已合併' : '成員已綁定',
    body: merged ? `${userName} 合併了「${offlineName}」的帳目` : `${userName} 已綁定為「${offlineName}」`,
    url: `/trips/${tripId}`,
  }
}
