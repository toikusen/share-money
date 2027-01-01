import { loadTripPhotos } from '@/lib/avatars'
import { readLedger } from '@/lib/ledger'
import { getPendingSettlementCount, getPendingSettlements, type PendingSettlement } from '@/lib/reviews'
import { createClient, getAuthUser } from '@/lib/supabase/server'
import type { ExpenseDisplayRow } from '@/components/expenses/ExpenseList'
import type { ActivityRow } from '@/components/trips/ActivityTimeline'
import { needsRate } from '@/lib/utils/daily-spend'
import { goneIds } from '@/lib/utils/member-merge'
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

/** `pending`: repayments waiting for me to confirm */
export type AppTrips = { me: string; pending: number; trips: (AppTrip & { members: { count: number }[] })[] }
export type AppReview = { me: string; settlements: PendingSettlement[] }
/** `names`: of everybody in the ledger, by user id */
export type AppActivity = { me: string; trip: { id: string; name: string }; names: Record<string, string>; rows: ActivityRow[] }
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
  const [pending, { data, error, count }] = await Promise.all([getPendingSettlementCount(), supabase
    .from('trips')
    .select(`${TRIP}, mine:trip_members!inner(user_id), members:trip_members(count)`, { count: 'exact' })
    .eq('mine.user_id', user.id)
    .order('created_at', { ascending: false })])
  if (error) throw error
  if (!Number.isInteger(pending)) throw new Error('Got no number of pending repayments')
  const rows = allRows('ledgers', data as unknown as (AppTrips['trips'][number] & { mine?: unknown })[] | null, count)
  rows.forEach(row => { delete row.mine })
  return { me: user.id, pending, trips: rows }
}

/** Repayments waiting for the caller, and nobody else's. */
export async function loadAppReview(): Promise<AppReview> {
  const user = await getAuthUser()
  if (!user) throw new Error('Nobody is signed in')
  return { me: user.id, settlements: await getPendingSettlements() }
}

/** The last 50 things done in a ledger, as on the website. null: there is none, or the caller is not in it. */
export async function loadAppActivity(tripId: string): Promise<AppActivity | null> {
  if (!UUID.test(tripId)) return null
  const [supabase, user] = await Promise.all([createClient(), getAuthUser()])
  if (!user) throw new Error('Nobody is signed in')
  const [trip, members, logs] = await Promise.all([
    supabase.from('trips').select('id, name').eq('id', tripId).maybeSingle(),
    supabase.from('trip_members').select('user_id, profiles(display_name)', { count: 'exact' }).eq('trip_id', tripId),
    supabase.from('activity_logs').select('id, action, details, created_at, actor_id, actor:profiles!actor_id(display_name)')
      .eq('trip_id', tripId).order('created_at', { ascending: false }).limit(50),
  ])
  const error = trip.error ?? members.error ?? logs.error
  if (error) throw error
  const people = allRows('members', members.data as unknown as { user_id: string; profiles: { display_name: string } | null }[] | null, members.count)
  // Row security hides all of it from everybody else already.
  if (!trip.data || !people.some(m => m.user_id === user.id)) return null
  return {
    me: user.id,
    trip: trip.data,
    names: Object.fromEntries(people.flatMap(m => (m.profiles ? [[m.user_id, m.profiles.display_name]] : []))),
    rows: (logs.data ?? []) as unknown as ActivityRow[],
  }
}

/** null: there is none, or the caller is not in it. Bank accounts are not even asked for. */
export async function loadAppLedger(tripId: string): Promise<AppLedger | null> {
  if (!UUID.test(tripId)) return null
  const [supabase, user] = await Promise.all([createClient(), getAuthUser()])
  if (!user) throw new Error('Nobody is signed in')

  const [ledger, photos] = await Promise.all([
    readLedger<AppTrip, { user_id: string; profiles: Member | null }, AppLedger['expenses'][number]>(supabase, tripId, { trip: TRIP, members: MEMBER, expenses: EXPENSE }),
    loadTripPhotos(supabase, tripId),
  ])
  if (!ledger) return null
  const { trip, members: memberships, expenses } = ledger
  const members = memberships.flatMap(m => (m.profiles ? [m.profiles] : []))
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
      gone: goneIds(members),
    })
    settlement = { view, line: settlementLine(view, user.id, id => members.find(m => m.id === id)?.display_name ?? '未知成員') }
  } catch (err) {
    console.error('Failed to work out the settlement', { tripId, error: err })
  }
  return { me: user.id, trip, members, expenses, photos, rateMissing: needsRate(expenses, trip.exchange_rate), settlement }
}
