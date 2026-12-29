import { createClient, getAuthUser } from '@/lib/supabase/server'
import { notFound } from 'next/navigation'
import { AddExpenseModal } from '@/components/expenses/AddExpenseModal'
import { ExpenseList, type ExpenseDisplayRow } from '@/components/expenses/ExpenseList'
import { loadTripPhotos } from '@/lib/avatars'
import { Amount } from '@/components/Amount'
import { MemberAvatar } from '@/components/MemberAvatar'
import { RateWarning } from '@/components/balance/RateWarning'
import { TripMembers } from '@/components/trips/TripMembers'
import { fetchForeignRates } from '@/lib/actions/trips'
import type { Versions } from '@/lib/utils/setting'
import type { ForeignCurrency } from '@/types/database'
import { TripSettings } from '@/components/trips/TripSettings'
import { getRequestSiteUrl } from '@/lib/site-url'
import { CURRENCIES, formatTWD, isRate } from '@/lib/utils/currency'
import { buildSettlementView, type LedgerRecord } from '@/lib/utils/settlement-view'
import { needsRate } from '@/lib/utils/daily-spend'
import { settlementLine, type SettlementLine } from '@/lib/utils/settlement-line'
import { formatTripDateRange } from '@/lib/utils/datetime'
import { LedgerTypeIcon } from '@/components/trips/LedgerTypeIcon'
import Link from 'next/link'

type Membership = { is_manager?: boolean; setting_versions?: Versions; profiles: MemberProfile | null }
type MemberProfile = { id: string; display_name: string; created_at: string; offline_trip_id: string | null; deleted_at: string | null; setting_versions?: Versions }

export default async function TripPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const supabase = await createClient()

  // All reads are independent (RLS authorizes each) — run them in one round trip's time
  const [
    user,
    siteUrl,
    { data: trip, error: tripError },
    { data: memberships, error: membershipsError },
    { data: expenses, error: expensesError },
    photos,
  ] = await Promise.all([
    getAuthUser(),
    getRequestSiteUrl(),
    supabase.from('trips').select('*').eq('id', id).single(),
    supabase
      .from('trip_members')
      .select('*, profiles(*)')
      .eq('trip_id', id)
      // '*': a database without is_manager (0032) then simply has no managers,
      // and without setting_versions (0036) nothing that can be saved.
      // Fixed order: the first one pays the odd cents of a new equal split.
      .order('joined_at')
      .order('user_id'),
    supabase
      .from('expenses')
      .select('*, expense_splits(*), payer:profiles!paid_by(id, display_name, created_at)')
      .eq('trip_id', id)
      .order('paid_at', { ascending: false })
      .order('created_at', { ascending: false }),
    loadTripPhotos(supabase, id),
  ])

  if (tripError && tripError.code !== 'PGRST116') {
    console.error('Failed to load trip', { tripId: id, error: tripError })
    throw new Error('無法載入帳本')
  }
  if (!trip) notFound()

  if (membershipsError) {
    console.error('Failed to load trip members', { tripId: id, error: membershipsError })
    throw new Error('無法載入帳本成員')
  }

  const members = ((memberships ?? []) as unknown as Membership[]).flatMap(m =>
    m.profiles ? [{ ...m.profiles, is_manager: m.is_manager === true && !m.profiles.deleted_at, manager_versions: m.setting_versions }] : [])

  if (expensesError) {
    console.error('Failed to load trip expenses', { tripId: id, error: expensesError })
    throw new Error('無法載入費用明細')
  }

  const expenseRows = (expenses ?? []) as unknown as ExpenseDisplayRow[]
  // 匯率表只在幣別還能動時要:純 TWD 帳本(隨時可開外幣),或外幣帳本還沒有費用。
  // fetchForeignRates 有一小時快取,純 TWD 帳本多帶這一次幾乎零成本。
  const currencyEditable = trip.foreign_currency == null || expenseRows.length === 0
  const foreignRates = currencyEditable ? await fetchForeignRates() : null
  const inviteUrl = `${siteUrl}/join/${trip.invite_token}`
  /** Deletes and edits the trip, and picks the managers */
  const isCreator = trip.created_by === user!.id
  /** Merges, unbinds, claim links and photos of 臨時成員; the RPCs refuse everyone else */
  const canManage = isCreator || members.some(m => m.id === user!.id && m.is_manager)
  const { data: bindings } = canManage
    ? await supabase.rpc('trip_member_bindings', { p_trip_id: id })
    : { data: null }

  // The one line about me comes from the same view the balance page shows.
  // Unreadable amounts must not turn into a wrong one, or into 已結清.
  const nameOf = (userId: string) => members.find(m => m.id === userId)?.display_name ?? '未知成員'
  let settlement: { line: SettlementLine; leftoverText: string | null } | null = null
  try {
    const { mine, leftoverText } = buildSettlementView({
      records: (expenses ?? []) as unknown as LedgerRecord[],
      memberIds: members.map(m => m.id),
      meId: user!.id,
      foreignCurrency: trip.foreign_currency,
      exchangeRate: trip.exchange_rate,
    })
    settlement = { line: settlementLine(mine, user!.id, nameOf), leftoverText }
  } catch (error) {
    console.error('Failed to work out the settlement', { tripId: id, error })
  }

  const faceOf = (userId: string) => ({
    id: userId, name: nameOf(userId), photo: photos[userId], self: userId === user!.id,
    guest: !!members.find(m => m.id === userId)?.offline_trip_id,
  })
  const rateMissing = needsRate(expenseRows, trip.exchange_rate)

  const pendingReceivers = expenseRows.filter(e => e.kind === 'settlement')
    .flatMap(e => e.expense_splits.filter(s => s.approval_status === 'pending').map(s => s.user_id))

  const meta = [
    formatTripDateRange(trip.start_date, trip.end_date),
    trip.foreign_currency && isRate(trip.exchange_rate) ? `1 ${CURRENCIES[trip.foreign_currency as ForeignCurrency].label} = NT$${trip.exchange_rate}` : '',
  ].filter(Boolean)
  const line = settlement?.line
  const toneClass = { owe: 'text-owe', gain: 'text-gain', wait: 'text-ink-2', settled: 'text-ink-2' }

  return (
    <main className="mx-auto max-w-lg px-[20px] pt-1.5 pb-[calc(var(--dock-height,0px)+1rem)] text-ink">
      <div className="@container">
        <header className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2.5 @max-[17rem]:grid-cols-2">
          <Link href="/trips" className="-ml-1 inline-flex min-h-11 min-w-11 items-center gap-1.5 justify-self-start whitespace-nowrap rounded-lg px-1 font-semibold text-accent-deep focus-visible:outline-2 focus-visible:outline-accent">
            <svg viewBox="0 0 11 20" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true" className="h-3.5 w-2">
              <path d="M10 1L1 10L10 19" />
            </svg>
            帳本
          </Link>
          <h1 className="flex min-w-0 items-center justify-center gap-2 py-1 text-xl font-bold leading-snug @max-[17rem]:order-last @max-[17rem]:col-span-2">
            <LedgerTypeIcon type={trip.type} size={24} />
            <span className="min-w-0 wrap-anywhere">{trip.name}</span>
          </h1>
          <div className="justify-self-end">
            <TripSettings
              tripId={id}
              name={trip.name}
              type={trip.type}
              startDate={trip.start_date}
              endDate={trip.end_date}
              isCreator={isCreator}
              foreignCurrency={trip.foreign_currency as ForeignCurrency | null}
              exchangeRate={trip.exchange_rate}
              rates={foreignRates}
              accounts={members.filter(m => m.id !== trip.created_by && !m.offline_trip_id && !m.deleted_at)
                .map(m => ({ id: m.id, name: m.display_name, photo: photos[m.id], manager: m.is_manager, versions: m.manager_versions }))}
              versions={trip.setting_versions}
            />
          </div>
        </header>
      </div>
      {meta.length > 0 && (
        <p className="flex flex-wrap justify-center gap-x-4 text-center text-[.9375rem] text-ink-2">
          {meta.map(part => <span key={part}>{part}</span>)}
        </p>
      )}

      {/* 結算入口:一整列都能按 */}
      <Link
        href={`/trips/${id}/balance`}
        className="@container mt-2.5 block rounded-xl bg-accent/10 text-ink no-underline! transition-colors hover:bg-accent/15 focus-visible:outline-2 focus-visible:outline-accent"
      >
        <span className="flex min-h-14 items-center gap-2 px-[12px] py-2">
          {line && <MemberAvatar {...faceOf(line.person ?? user!.id)} className="text-base @max-[14rem]:hidden" />}
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-baseline justify-between gap-x-3">
              <span className="min-w-0 wrap-anywhere text-[1.0625rem] font-semibold">{line?.text ?? '結算金額算不出來，請稍後再試'}</span>
              {line?.amountTWD != null && (
                <Amount rem={1.25} share={76} className={`ml-auto font-bold! ${toneClass[line.tone]}`}>{formatTWD(line.amountTWD)}</Amount>
              )}
            </span>
            {line?.notes.map(note => (
              <span key={note.text} className="flex flex-wrap items-baseline justify-between gap-x-3 text-[.9375rem] text-ink-2">
                <span className="min-w-0 wrap-anywhere">{note.text}</span>
                {note.amountTWD !== null && <Amount rem={.9375} share={76} className="ml-auto">{formatTWD(note.amountTWD)}</Amount>}
              </span>
            ))}
            {settlement?.leftoverText && <span className="block text-[.9375rem] text-ink-2">{settlement.leftoverText}</span>}
          </span>
          <span className="sr-only">，看結算</span>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="size-4 shrink-0 text-accent-deep">
            <path d="M9 18l6-6-6-6" />
          </svg>
        </span>
      </Link>
      {rateMissing && <RateWarning />}

      <TripMembers tripId={id} members={members} currentUserId={user!.id} exchangeRate={trip.exchange_rate} inviteUrl={inviteUrl} creatorId={trip.created_by} canManage={canManage} pendingReceivers={pendingReceivers} photos={photos} bindings={bindings ?? []} />

      <ExpenseList
        key={id}
        tripId={id}
        expenses={expenseRows}
        members={members}
        currentUserId={user!.id}
        exchangeRate={trip.exchange_rate}
        foreignCurrency={trip.foreign_currency}
        startDate={trip.start_date}
        endDate={trip.end_date}
      />

      <AddExpenseModal tripId={id} members={members} currentUserId={user!.id} foreignCurrency={trip.foreign_currency} />
    </main>
  )
}
