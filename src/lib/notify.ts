// Pure helpers for push notifications: recipient selection and copy. No I/O.

export type NotificationPayload = { title: string; body: string; url: string }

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

/** To the trip creator: someone took over an offline member through a claim link. */
export function memberBoundPayload(userName: string, offlineName: string, merged: boolean, tripId: string): NotificationPayload {
  return {
    title: merged ? '成員帳目已合併' : '成員已綁定',
    body: merged ? `${userName} 合併了「${offlineName}」的帳目` : `${userName} 已綁定為「${offlineName}」`,
    url: `/trips/${tripId}`,
  }
}
