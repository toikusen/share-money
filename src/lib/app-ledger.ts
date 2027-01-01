import { fetchForeignRates } from '@/lib/actions/trips'
import { loadTripPhotos, photoSrc } from '@/lib/avatars'
import { readLedger } from '@/lib/ledger'
import { getPendingSettlementCount, getPendingSettlements, type PendingSettlement } from '@/lib/reviews'
import { createClient, getAuthUser } from '@/lib/supabase/server'
import type { ExpenseDisplayRow } from '@/components/expenses/ExpenseList'
import type { ActivityRow } from '@/components/trips/ActivityTimeline'
import { FOREIGN_CURRENCIES } from '@/lib/utils/currency'
import { needsRate } from '@/lib/utils/daily-spend'
import { peekOutcome, type JoinCandidate } from '@/lib/utils/join'
import type { Versions } from '@/lib/utils/setting'
import { goneIds } from '@/lib/utils/member-merge'
import { settlementLine, type SettlementLine } from '@/lib/utils/settlement-line'
import { buildSettlementView, type LedgerRecord, type SettlementView } from '@/lib/utils/settlement-view'
import type { ForeignCurrency, Trip } from '@/types/database'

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
/** What the form for a new ledger starts with; null = type it in */
export type AppNewTrip = { me: string; rates: Record<ForeignCurrency, number | null> }
/** What an invite link shows to somebody who is not in the ledger: names and how many entries. `joined`: its id, only for its members */
export type AppJoin = { me: string; candidates: JoinCandidate[]; joined: string | null }
/** What the link of one offline member shows. `current_name`: who the caller already is in that ledger */
export type AppClaim = { me: string; trip_name: string; member_name: string; expense_count: number; current_name: string | null }
/** `deleted`: deleting the account stopped halfway, only the login is left */
export type AppSettings = { me: string } & ({ deleted: true } | {
  deleted: false; name: string; versions: Versions; email: string; photo: string | null
  /** There is a Google photo and it is not the one in use */
  offerGoogle: boolean
})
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

/** The rates come from another website; the form does not wait for it for long. */
const RATES_LIMIT_MS = 3_000

export async function loadAppNewTrip(): Promise<AppNewTrip> {
  const user = await getAuthUser()
  if (!user) throw new Error('Nobody is signed in')
  const none = Object.fromEntries(FOREIGN_CURRENCIES.map(c => [c, null])) as AppNewTrip['rates']
  let timer: ReturnType<typeof setTimeout> | undefined
  const rates = await Promise.race([fetchForeignRates(), new Promise<AppNewTrip['rates']>(late => { timer = setTimeout(() => late(none), RATES_LIMIT_MS) })])
  clearTimeout(timer)
  return { me: user.id, rates }
}

/** null: the link is not one. */
export async function loadAppJoin(token: string): Promise<AppJoin | null> {
  if (!UUID.test(token)) return null
  const [supabase, user] = await Promise.all([createClient(), getAuthUser()])
  if (!user) throw new Error('Nobody is signed in')
  const [peek, mine] = await Promise.all([
    supabase.rpc('peek_trip_invite', { p_invite_token: token }),
    supabase.from('trips').select('id, mine:trip_members!inner(user_id)').eq('invite_token', token).eq('mine.user_id', user.id).maybeSingle(),
  ])
  const outcome = peekOutcome(peek.error)
  if (outcome === 'invalid') return null
  if (outcome !== 'ok') throw peek.error
  if (mine.error) throw mine.error
  const candidates = (peek.data as JoinCandidate[]).map(({ offline_id, member_name, expense_count }) => ({ offline_id, member_name, expense_count }))
  return { me: user.id, candidates, joined: mine.data?.id ?? null }
}

/** null: used, expired, replaced by a newer one, or never a link. */
export async function loadAppClaim(token: string): Promise<AppClaim | null> {
  if (!UUID.test(token)) return null
  const [supabase, user] = await Promise.all([createClient(), getAuthUser()])
  if (!user) throw new Error('Nobody is signed in')
  const { data, error } = await supabase.rpc('peek_member_claim', { p_token: token })
  if (error?.message.includes('INVALID_CLAIM')) return null
  const peek = (data as Omit<AppClaim, 'me'>[] | null)?.[0]
  if (error || !peek) throw error ?? new Error('Got nothing about a link that counts')
  const { trip_name, member_name, expense_count, current_name } = peek
  return { me: user.id, trip_name, member_name, expense_count, current_name }
}

/** Without versions nothing could be saved, so that is an error and no form. Bank accounts are not even asked for. */
export async function loadAppSettings(): Promise<AppSettings> {
  const [supabase, user] = await Promise.all([createClient(), getAuthUser()])
  if (!user) throw new Error('Nobody is signed in')
  const [profile, face] = await Promise.all([
    supabase.from('profiles').select('display_name, setting_versions, deleted_at').eq('id', user.id).single(),
    supabase.rpc('get_my_avatar'),
  ])
  if (profile.error) throw profile.error
  const { display_name: name, setting_versions: versions, deleted_at: deletedAt } = profile.data
  if (deletedAt) return { me: user.id, deleted: true }
  if (typeof versions !== 'object' || !versions) throw new Error('Got no versions of the settings')
  // As on the website: a face is a nicety, the rest works without it.
  if (face.error) console.error('Failed to load my avatar', face.error)
  const avatar = (face.data as { mode: string; google_url: string | null; version: string | null }[] | null)?.[0]
  return {
    me: user.id, deleted: false, name, versions, email: user.email ?? '',
    photo: avatar && avatar.mode !== 'text' ? photoSrc(user.id, avatar) : null,
    offerGoogle: !!avatar?.google_url && avatar.mode !== 'google',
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
