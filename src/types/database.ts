export type Currency = 'JPY' | 'KRW' | 'VND' | 'USD' | 'HKD' | 'CNY' | 'EUR' | 'THB' | 'GBP' | 'TWD'

/** Any currency a trip can use as its foreign currency — everything except the home currency TWD. */
export type ForeignCurrency = Exclude<Currency, 'TWD'>

export type ExpenseKind = 'expense' | 'settlement'

/** Ledger type — display and form defaults only, never affects settlement math. */
export type LedgerType = 'travel' | 'club' | 'company' | 'dining' | 'household' | 'other'

export type Profile = {
  id: string
  display_name: string
  created_at: string
  /** Non-null = offline member (name only, no account) of this trip. */
  offline_trip_id?: string | null
  /** 0036+: of name */
  setting_versions?: Record<string, number>
}

export type Trip = {
  id: string
  name: string
  created_by: string
  /** null = pure-TWD ledger (FX off); always null together with foreign_currency */
  exchange_rate: number | null
  invite_token: string
  created_at: string
  start_date: string | null
  end_date: string | null
  foreign_currency: Currency | null
  type: LedgerType
  /** 0036+: of rate (with the currency), name, type and dates; see lib/utils/setting.ts */
  setting_versions?: Record<string, number>
}

export type TripMember = {
  trip_id: string
  user_id: string
  joined_at: string
  /** 0032+: may manage 臨時成員 like the creator */
  is_manager: boolean
  /** 0036+: of manager */
  setting_versions?: Record<string, number>
}

export type Expense = {
  id: string
  trip_id: string
  title: string
  amount: number
  currency: Currency
  paid_by: string
  created_by: string
  paid_at: string
  note: string | null
  created_at: string
  kind: ExpenseKind
  /** 0035+: one higher with every change; an edit says which one it started from */
  version: number
}

export type ApprovalStatus = 'pending' | 'approved' | 'rejected'

export type ExpenseSplit = {
  expense_id: string
  user_id: string
  amount: number
  approval_status: ApprovalStatus
}

export type SplitInput = {
  user_id: string
  amount: number
}

// Join type for display
export type TripWithMembers = Trip & {
  trip_members: Array<TripMember & { profiles: Profile }>
}

export type ExpenseWithSplits = Expense & {
  expense_splits: ExpenseSplit[]
  payer: Profile
}

// Changed-fields-only diff stored in activity_logs.details.old / .new.
// amount and currency are always written together.
export type ExpenseDiff = {
  title?: string
  amount?: number
  currency?: Currency
  paid_by?: string
  paid_at?: string
  note?: string | null
  splits?: SplitInput[]
}

// Discriminated on action so consumers get narrowing per event shape.
export type ActivityEvent =
  | { action: 'trip.created' | 'member.joined'; details: Record<string, never> }
  | { action: 'trip.rate_updated'; details: { old_rate: number; new_rate: number } }
  | { action: 'expense.created' | 'expense.deleted'; details: { title: string; amount: number; currency: Currency } }
  // title is the post-update title snapshot, for display
  | { action: 'expense.updated'; details: { title: string; old: ExpenseDiff; new: ExpenseDiff } }
  // History only: expense approval was removed in 0028, no new rows are written
  | { action: 'expense.approved' | 'expense.rejected'; details: { title: string; amount: number; currency: Currency } }
  // from_user (0024+) = payer; differs from the actor when an offline member paid
  | { action: 'settlement.created'; details: { amount: number; currency: Currency; to_user: string; from_user?: string } }
  | { action: 'settlement.confirmed' | 'settlement.rejected'; details: { amount: number; currency: Currency; from_user: string } }
  | { action: 'settlement.deleted'; details: { title: string; amount: number; currency: Currency; to_user: string; from_user?: string } }
  // name is a snapshot: the placeholder profile may be renamed or removed later
  | { action: 'member.added_offline' | 'member.removed_offline'; details: { offline_id: string; name: string } }
  | { action: 'member.renamed_offline'; details: { offline_id: string; old_name: string; name: string } }
  // actor = the account that bound, or the trip creator for a merge (0030+); merged = it was already a member
  | { action: 'member.bound'; details: { offline_name: string; user_id: string; merged: boolean } }
  // user_id = who became, or no longer is, a manager; actor = trip creator (0032+)
  | { action: 'member.manager_added' | 'member.manager_removed'; details: { user_id: string } }
  // actor = trip creator or manager (0032+); user_id = the account that was removed (0026+); offline_id since 0029.
  // merged (0030+) = a merge was undone: the account stays, `changed` was edited since and left alone
  | { action: 'member.unbound'; details: { offline_name: string; user_id: string; offline_id?: string; merged?: true; restored?: number; deleted?: number; changed?: { expense_id: string; title: string }[] } }

export type ActivityAction = ActivityEvent['action']

export type ActivityLog = {
  id: string
  trip_id: string
  actor_id: string
  created_at: string
} & ActivityEvent

export type PaymentAccount = {
  user_id: string
  bank_code: string
  account_number: string
  account_holder: string | null
  updated_at: string
}

export type PushSubscriptionRow = {
  id: string
  user_id: string
  endpoint: string
  p256dh: string
  auth: string
  created_at: string
}
