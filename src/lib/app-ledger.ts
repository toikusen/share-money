import { loadTripPhotos } from '@/lib/avatars'
import { createClient, getAuthUser } from '@/lib/supabase/server'
import type { ExpenseDisplayRow } from '@/components/expenses/ExpenseList'
import { needsRate } from '@/lib/utils/daily-spend'
import { settlementLine, type SettlementLine } from '@/lib/utils/settlement-line'
import { buildSettlementView, type LedgerRecord, type SettlementView } from '@/lib/utils/settlement-view'
import type { Trip } from '@/types/database'

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/** Every column by name: what the app gets is decided here, not by the next migration. */
const TRIP = 'id, name, type, created_by, created_at, start_date, end_date, foreign_currency, exchange_rate'
const PERSON = 'id, display_name, created_at'
const MEMBER = `user_id, profiles(${PERSON}, offline_trip_id, deleted_at)`
const EXPENSE = `id, title, amount, currency, paid_by, created_by, paid_at, created_at, note, kind, version, expense_splits(expense_id, user_id, amount, approval_status), payer:profiles!paid_by(${PERSON})`

type AppTrip = Omit<Trip, 'invite_token' | 'setting_versions'>
type Member = { id: string; display_name: string; created_at: string; offline_trip_id: string | null; deleted_at: string | null }

export type AppTrips = { me: string; trips: (AppTrip & { members: { count: number }[] })[] }
export type AppLedger = {
  me: string
  trip: AppTrip
  /** In the order of joining: the first one pays the odd cents of a new equal split */
  members: Member[]
  /** Newest first */
  expenses: (ExpenseDisplayRow & { created_at: string })[]
  /** Address by user id; the site's own ones start with a slash and want the token */
  photos: Record<string, string>
  /** Foreign amounts are counted without a rate */
  rateMissing: boolean
  /** What the website shows as well. null = cannot be worked out, which is not the same as settled */
  settlement: { view: SettlementView; line: SettlementLine } | null
}

/** All rows, or none at all: the database cuts long lists short without an error (max_rows). */
function allRows<Row>(what: string, rows: Row[] | null, count: number | null | undefined): Row[] {
  if (!rows || rows.length !== count) throw new Error(`Got ${rows?.length} of ${count} ${what}`)
  return rows
}

export async function loadAppTrips(): Promise<AppTrips> {
  const [supabase, user] = await Promise.all([createClient(), getAuthUser()])
  if (!user) throw new Error('Nobody is signed in')
  const { data, error, count } = await supabase
    .from('trips')
    .select(`${TRIP}, mine:trip_members!inner(user_id), members:trip_members(count)`, { count: 'exact' })
    .eq('mine.user_id', user.id)
    .order('created_at', { ascending: false })
  if (error) throw error
  const rows = allRows('ledgers', data as unknown as (AppTrips['trips'][number] & { mine?: unknown })[] | null, count)
  rows.forEach(row => { delete row.mine })
  return { me: user.id, trips: rows }
}

type LedgerRow = AppTrip & {
  members: { user_id: string; profiles: Member | null }[]
  member_count: { count: number }[]
  expenses: AppLedger['expenses']
  expense_count: { count: number }[]
}

/** null: there is none, or the caller is not in it. Bank accounts are not even asked for. */
export async function loadAppLedger(tripId: string): Promise<AppLedger | null> {
  if (!UUID.test(tripId)) return null
  const [supabase, user] = await Promise.all([createClient(), getAuthUser()])
  if (!user) throw new Error('Nobody is signed in')

  // One question, so one moment: read apart, somebody removed in between would
  // get their ledger without its expenses, and a new rate the old amounts.
  const [{ data, error }, photos] = await Promise.all([
    supabase
      .from('trips')
      .select(`${TRIP}, members:trip_members(${MEMBER}), member_count:trip_members(count), expenses(${EXPENSE}), expense_count:expenses(count)`)
      .eq('id', tripId)
      .order('joined_at', { referencedTable: 'members' })
      .order('user_id', { referencedTable: 'members' })
      .order('paid_at', { referencedTable: 'expenses', ascending: false })
      .order('created_at', { referencedTable: 'expenses', ascending: false })
      .maybeSingle(),
    loadTripPhotos(supabase, tripId),
  ])
  if (error) throw error
  if (!data) return null
  const { members: memberships, member_count, expenses: records, expense_count, ...trip } = data as unknown as LedgerRow
  const members = allRows('members', memberships, member_count?.[0]?.count).flatMap(m => (m.profiles ? [m.profiles] : []))
  const expenses = allRows('expenses', records, expense_count?.[0]?.count)
  // Row security hides the ledger from everybody else already.
  if (!memberships.some(m => m.user_id === user.id)) return null

  let settlement: AppLedger['settlement'] = null
  try {
    const view = buildSettlementView({
      records: expenses as unknown as LedgerRecord[],
      memberIds: members.map(m => m.id),
      meId: user.id,
      foreignCurrency: trip.foreign_currency,
      exchangeRate: trip.exchange_rate,
    })
    settlement = { view, line: settlementLine(view.mine, user.id, id => members.find(m => m.id === id)?.display_name ?? '未知成員') }
  } catch (err) {
    console.error('Failed to work out the settlement', { tripId, error: err })
  }
  return { me: user.id, trip, members, expenses, photos, rateMissing: needsRate(expenses, trip.exchange_rate), settlement }
}
