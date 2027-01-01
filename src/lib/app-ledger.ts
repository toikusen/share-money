import { fetchForeignRates } from '@/lib/actions/trips'
import { blockedInLink, hideActivity, hideBindings, loadBlocked, loadHidden } from '@/lib/hidden'
import { readLedger } from '@/lib/ledger'
import { reportsFor } from '@/lib/reports'
import { getPendingSettlementCount, getPendingSettlements, type PendingSettlement } from '@/lib/reviews'
import { getRequestSiteUrl } from '@/lib/site-url'
import { createClient, getAuthUser } from '@/lib/supabase/server'
import type { ExpenseDisplayRow } from '@/components/expenses/ExpenseList'
import type { ActivityRow } from '@/components/trips/ActivityTimeline'
import type { Binding } from '@/components/trips/BoundMember'
import { FOREIGN_CURRENCIES } from '@/lib/utils/currency'
import { hiddenMark, nameSeen, tripSeen, type HiddenByMe } from '@/lib/utils/hide'
import { needsRate } from '@/lib/utils/daily-spend'
import { peekOutcome, type JoinCandidate } from '@/lib/utils/join'
import type { Versions } from '@/lib/utils/setting'
import type { Waiting } from '@/lib/utils/reports'
import { goneIds } from '@/lib/utils/member-merge'
import { settlementLine, type SettlementLine } from '@/lib/utils/settlement-line'
import { buildSettlementView, type LedgerRecord, type SettlementView } from '@/lib/utils/settlement-view'
import type { ApprovalStatus, ExpenseKind, ForeignCurrency, Trip } from '@/types/database'

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/** Every column by name: what the app gets is decided here, not by the next migration. */
const TRIP = 'id, name, type, created_by, created_at, start_date, end_date, foreign_currency, exchange_rate'
const PERSON = 'id, display_name, created_at'
const MEMBER = `user_id, profiles(${PERSON}, offline_trip_id, deleted_at)`
const EXPENSE = `id, title, amount, currency, paid_by, created_by, paid_at, created_at, note, kind, version, expense_splits(expense_id, user_id, amount, approval_status), payer:profiles!paid_by(${PERSON})`

type AppTrip = Omit<Trip, 'invite_token' | 'setting_versions'>
type Member = { id: string; display_name: string; created_at: string; offline_trip_id: string | null; deleted_at: string | null }

/** `pending`: repayments waiting for me to confirm */
/** `name`: how the others see the caller; null = could not be read */
/** `hiddenMark`: see lib/utils/hide.ts */
export type AppTrips = { me: string; hiddenMark: string; name: string | null; pending: number; trips: (AppTrip & { members: { count: number }[] })[] }
export type AppReview = { me: string; settlements: PendingSettlement[] }
/** `names`: of everybody in the ledger, by user id */
export type AppActivity = { me: string; trip: { id: string; name: string }; names: Record<string, string>; rows: ActivityRow[] }
/** What the form for a new ledger starts with; null = type it in */
export type AppNewTrip = { me: string; rates: Record<ForeignCurrency, number | null> }
/** What an invite link shows to somebody who is not in the ledger: names and how many entries. `joined`: its id, only for its members */
export type AppJoin = { me: string; candidates: JoinCandidate[]; joined: string | null; blocked: boolean }
/** What the link of one offline member shows. `current_name`: who the caller already is in that ledger. `seen_at`: by the server, from before the link was read; whoever uses it does so later */
export type AppClaim = { me: string; trip_name: string; member_name: string; expense_count: number; current_name: string | null; seen_at: string; blocked: boolean }
/** `deleted`: deleting the account stopped halfway, only the login is left */
export type AppSettings = { me: string } & ({ deleted: true } | {
  deleted: false; name: string; versions: Versions; email: string
  /** Only for who handles reports; null = could not be read */
  reports?: Waiting | null
  /** Whom the caller blocked, without names, and how much they reported is hidden; null = could not be read */
  hiding: HiddenByMe | null
})
/** The screen 成員. What somebody may do is decided by the database; this only says what to offer. */
export type AppMembers = {
  me: string
  trip: { id: string; name: string; created_by: string }
  inviteUrl: string
  /** The creator or a manager */
  canManage: boolean
  /** `setting_versions`: of the name of an offline member. `manager_versions`: for the creator, who picks the managers. */
  members: (Member & { is_manager: boolean; setting_versions?: Versions; manager_versions?: Versions })[]
  /** Who still has a repayment to confirm, and who took over an offline member: for those who can manage */
  pendingReceivers: string[]
  bindings: Binding[]
}
/** The screen 帳本設定 */
export type AppTripSettings = {
  me: string
  trip: AppTrip
  versions: Versions
  isCreator: boolean
  /** While the currency itself can still be chosen; null = only the rate */
  rates: Record<ForeignCurrency, number | null> | null
  /** Everyone who can be a manager; only for the creator */
  accounts: { id: string; name: string; manager: boolean; versions?: Versions }[]
}
export type AppLedger = {
  me: string
  /** See lib/utils/hide.ts */
  hiddenMark: string
  trip: AppTrip
  /** In the order of joining: the first one pays the odd cents of a new equal split */
  members: Member[]
  /** Newest first */
  expenses: (ExpenseDisplayRow & { created_at: string })[]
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
  const [hidden, pending, { data, error, count }, profile] = await Promise.all([loadHidden(), getPendingSettlementCount(), supabase
    .from('trips')
    .select(`${TRIP}, mine:trip_members!inner(user_id), members:trip_members(count)`, { count: 'exact' })
    .eq('mine.user_id', user.id)
    .order('created_at', { ascending: false }),
  supabase.from('profiles').select('display_name').eq('id', user.id)])
  if (error) throw error
  if (!Number.isInteger(pending)) throw new Error('Got no number of pending repayments')
  const rows = allRows('ledgers', data as unknown as (AppTrips['trips'][number] & { mine?: unknown })[] | null, count)
  rows.forEach(row => { delete row.mine })
  // Only for the reminder to choose a name: the list works without it
  const name = (profile.data as { display_name?: string }[] | null)?.[0]?.display_name ?? null
  return { me: user.id, hiddenMark: await hiddenMark(hidden), name, pending, trips: rows.map(row => tripSeen(hidden, row)) }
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
  const [hidden, trip, members, logs] = await Promise.all([
    loadHidden(),
    supabase.from('trips').select('id, name, created_by').eq('id', tripId).maybeSingle(),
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
    trip: { id: trip.data.id, name: tripSeen(hidden, trip.data).name },
    names: Object.fromEntries(people.flatMap(m => (m.profiles ? [[m.user_id, nameSeen(hidden, m.user_id, m.profiles.display_name)]] : []))),
    rows: await hideActivity(tripId, (logs.data ?? []) as unknown as ActivityRow[]),
  }
}

/** The rates come from another website; the form does not wait for it for long. */
const RATES_LIMIT_MS = 3_000

async function ratesInTime(): Promise<AppNewTrip['rates']> {
  const none = Object.fromEntries(FOREIGN_CURRENCIES.map(c => [c, null])) as AppNewTrip['rates']
  let timer: ReturnType<typeof setTimeout> | undefined
  const rates = await Promise.race([fetchForeignRates(), new Promise<AppNewTrip['rates']>(late => { timer = setTimeout(() => late(none), RATES_LIMIT_MS) })])
  clearTimeout(timer)
  return rates
}

export async function loadAppNewTrip(): Promise<AppNewTrip> {
  const user = await getAuthUser()
  if (!user) throw new Error('Nobody is signed in')
  return { me: user.id, rates: await ratesInTime() }
}

type ManagedMember = { user_id: string; is_manager: boolean; setting_versions: Versions | null; profiles: (Member & { setting_versions: Versions | null }) | null }
type ManagedExpense = { id: string; kind: ExpenseKind; expense_splits: { user_id: string; approval_status: ApprovalStatus }[] }

/** What both screens about a ledger itself start from; null for everybody who is not in it. */
async function readManaged<T extends { created_by: string }>(supabase: Awaited<ReturnType<typeof createClient>>, tripId: string, me: string, trip: string) {
  const ledger = await readLedger<T, ManagedMember, ManagedExpense>(supabase, tripId, {
    trip,
    members: `user_id, is_manager, setting_versions, profiles(${PERSON}, offline_trip_id, deleted_at, setting_versions)`,
    expenses: 'id, kind, expense_splits(user_id, approval_status)',
  })
  // Row security hides the ledger from everybody else already.
  if (!ledger?.members.some(m => m.user_id === me)) return null
  const isCreator = ledger.trip.created_by === me
  const members: AppMembers['members'] = ledger.members.flatMap(({ is_manager, setting_versions: managerVersions, profiles }) => {
    if (!profiles) return []
    const { setting_versions: nameVersions, ...person } = profiles
    return [{
      ...person,
      is_manager: is_manager === true && !person.deleted_at,
      // Nobody else can save them
      ...(person.offline_trip_id && nameVersions && { setting_versions: nameVersions }),
      ...(isCreator && managerVersions && { manager_versions: managerVersions }),
    }]
  })
  return { trip: ledger.trip, expenses: ledger.expenses, members, isCreator }
}

/** null: there is none, or the caller is not in it. The invite link is only in here, never with the amounts. */
export async function loadAppMembers(tripId: string): Promise<AppMembers | null> {
  if (!UUID.test(tripId)) return null
  const [supabase, user, siteUrl] = await Promise.all([createClient(), getAuthUser(), getRequestSiteUrl()])
  if (!user) throw new Error('Nobody is signed in')
  const ledger = await readManaged<Pick<Trip, 'id' | 'name' | 'created_by' | 'invite_token'>>(supabase, tripId, user.id, 'id, name, created_by, invite_token')
  if (!ledger) return null
  const { trip: { invite_token: token, id, name, created_by }, expenses, members, isCreator } = ledger
  if (!token) throw new Error('Got no invite link')
  const canManage = isCreator || members.some(m => m.id === user.id && m.is_manager)
  let bindings: Binding[] = []
  if (canManage) {
    const { data, error } = await supabase.rpc('trip_member_bindings', { p_trip_id: tripId })
    // Without them somebody who took over an offline member would look like one who did not.
    if (error) throw error
    bindings = await hideBindings(tripId, (data as Binding[]).map(({ user_id, offline_name, merged, can_undo }) => ({ user_id, offline_name, merged, can_undo })))
  }
  return {
    me: user.id, trip: { id, name, created_by }, inviteUrl: `${siteUrl}/join/${token}`, canManage, members, bindings,
    pendingReceivers: !canManage ? [] : [...new Set(expenses.filter(e => e.kind === 'settlement')
      .flatMap(e => e.expense_splits.filter(s => s.approval_status === 'pending').map(s => s.user_id)))],
  }
}

/** null: there is none, or the caller is not in it. Without versions nothing could be saved, so that is an error and no form. */
export async function loadAppTripSettings(tripId: string): Promise<AppTripSettings | null> {
  if (!UUID.test(tripId)) return null
  const [supabase, user] = await Promise.all([createClient(), getAuthUser()])
  if (!user) throw new Error('Nobody is signed in')
  const ledger = await readManaged<AppTrip & { setting_versions: Versions | null }>(supabase, tripId, user.id, `${TRIP}, setting_versions`)
  if (!ledger) return null
  const { trip: { setting_versions: versions, ...trip }, expenses, members, isCreator } = ledger
  if (typeof versions !== 'object' || !versions) throw new Error('Got no versions of the ledger')
  return {
    me: user.id, trip, versions, isCreator,
    rates: trip.foreign_currency === null || expenses.length === 0 ? await ratesInTime() : null,
    accounts: !isCreator ? [] : members.filter(m => m.id !== trip.created_by && !m.offline_trip_id && !m.deleted_at)
      .map(m => ({ id: m.id, name: m.display_name, manager: m.is_manager, versions: m.manager_versions })),
  }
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
  return { me: user.id, candidates, joined: mine.data?.id ?? null, blocked: await blockedInLink(token) }
}

/** null: used, expired, replaced by a newer one, or never a link. */
export async function loadAppClaim(token: string): Promise<AppClaim | null> {
  if (!UUID.test(token)) return null
  const [supabase, user] = await Promise.all([createClient(), getAuthUser()])
  if (!user) throw new Error('Nobody is signed in')
  const seenAt = new Date().toISOString()
  const { data, error } = await supabase.rpc('peek_member_claim', { p_token: token })
  if (error?.message.includes('INVALID_CLAIM')) return null
  const peek = (data as Omit<AppClaim, 'me' | 'seen_at' | 'blocked'>[] | null)?.[0]
  if (error || !peek) throw error ?? new Error('Got nothing about a link that counts')
  const { trip_name, member_name, expense_count, current_name } = peek
  return { me: user.id, trip_name, member_name, expense_count, current_name, seen_at: seenAt, blocked: await blockedInLink(token) }
}

/** Without versions nothing could be saved, so that is an error and no form. Bank accounts are not even asked for. */
export async function loadAppSettings(): Promise<AppSettings> {
  const [supabase, user] = await Promise.all([createClient(), getAuthUser()])
  if (!user) throw new Error('Nobody is signed in')
  const profile = await supabase.from('profiles').select('display_name, setting_versions, deleted_at').eq('id', user.id).single()
  if (profile.error) throw profile.error
  const { display_name: name, setting_versions: versions, deleted_at: deletedAt } = profile.data
  if (deletedAt) return { me: user.id, deleted: true }
  if (typeof versions !== 'object' || !versions) throw new Error('Got no versions of the settings')
  const [reports, hiding] = await Promise.all([reportsFor(user.id), loadBlocked()])
  return { me: user.id, deleted: false, name, versions, email: user.email ?? '', hiding, ...(reports !== undefined && { reports }) }
}

/** null: there is none, or the caller is not in it. Bank accounts are not even asked for. */
export async function loadAppLedger(tripId: string): Promise<AppLedger | null> {
  if (!UUID.test(tripId)) return null
  const [supabase, user] = await Promise.all([createClient(), getAuthUser()])
  if (!user) throw new Error('Nobody is signed in')

  // Read once: loadHidden asks again with every call here, and the mark has to be that of what is replaced.
  const hidden = await loadHidden()
  const ledger = await readLedger<AppTrip, { user_id: string; profiles: Member | null }, AppLedger['expenses'][number]>(supabase, tripId, { trip: TRIP, members: MEMBER, expenses: EXPENSE }, hidden)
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
  return { me: user.id, hiddenMark: await hiddenMark(hidden), trip, members, expenses, rateMissing: needsRate(expenses, trip.exchange_rate), settlement }
}
