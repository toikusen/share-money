import { createClient, getAuthUser } from '@/lib/supabase/server'
import { notFound } from 'next/navigation'
import { AddExpenseModal } from '@/components/expenses/AddExpenseModal'
import { ExpenseList, type ExpenseDisplayRow } from '@/components/expenses/ExpenseList'
import { DailySpendChart } from '@/components/expenses/DailySpendChart'
import { loadTripPhotos } from '@/lib/avatars'
import { TripMembers } from '@/components/trips/TripMembers'
import { deleteTripAction, updateExchangeRateAction, fetchForeignRates } from '@/lib/actions/trips'
import { TripCurrencyEditor } from '@/components/trips/TripCurrencyEditor'
import type { ForeignCurrency } from '@/types/database'
import { getRequestSiteUrl } from '@/lib/site-url'
import { DeleteTripButton } from '@/components/trips/DeleteTripButton'
import { EditTripInfoButton } from '@/components/trips/EditTripInfoButton'
import { calculateMemberStats } from '@/lib/utils/balance'
import { countsTowardBalance } from '@/lib/utils/expenses'
import { formatTWD, usableRate } from '@/lib/utils/currency'
import { buildSettlementView, type LedgerRecord } from '@/lib/utils/settlement-view'
import { formatTripDateRange } from '@/lib/utils/datetime'
import { LedgerTypeIcon } from '@/components/trips/LedgerTypeIcon'
import Link from 'next/link'

type Membership = { is_manager?: boolean; profiles: MemberProfile | null }
type MemberProfile = { id: string; display_name: string; created_at: string; offline_trip_id: string | null; deleted_at: string | null }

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
      .select('*, profiles(id, display_name, created_at, offline_trip_id, deleted_at)')
      .eq('trip_id', id)
      // '*': a database without is_manager (0032) then simply has no managers.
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
    m.profiles ? [{ ...m.profiles, is_manager: m.is_manager === true && !m.profiles.deleted_at }] : [])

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

  // 你的目前淨額 — 結算入口直接預告答案。費用記了就算,還款要收款方確認才算。
  const countedRows = expenseRows.filter(countsTowardBalance)
  const statRows = countedRows.map(e => ({ id: e.id, amount: e.amount, currency: e.currency, paid_by: e.paid_by }))
  const splitRows = countedRows.flatMap(e =>
    e.expense_splits.map(s => ({ expense_id: e.id, user_id: s.user_id, amount: s.amount }))
  )
  // 純 TWD 帳本沒有匯率,用 1 數學上等價(金額本來就是 TWD)
  const stats = calculateMemberStats(statRows, splitRows, usableRate(trip.exchange_rate))
  const myNet = stats.find(s => s.userId === user!.id)?.netTWD ?? 0
  // Settled or not is decided by the same view the balance page shows
  const { mine, leftoverText } = buildSettlementView({
    records: (expenses ?? []) as unknown as LedgerRecord[],
    memberIds: members.map(m => m.id),
    meId: user!.id,
    foreignCurrency: trip.foreign_currency,
    exchangeRate: trip.exchange_rate,
  })
  const settled = mine.length === 0
  const waiting = !settled && mine.every(r => r.remainingTWD === 0)
  const netWord = settled ? '已結清' : waiting ? '待確認' : myNet > 0 ? '你應收' : '你應付'
  const netClass = settled || waiting ? 'text-ink-3' : myNet > 0 ? 'text-gain' : 'text-owe'
  // Whole dollars, except below NT$1 where rounding would show 0 or double it
  const money = (twd: number) => twd < 1 ? formatTWD(twd) : `NT$${Math.round(twd).toLocaleString('zh-TW')}`
  const pendingSum = (rows: typeof mine) => rows.reduce((sum, r) => sum + r.pendingTWD, 0)
  const sentTWD = pendingSum(mine.filter(r => r.from === user!.id))
  const receivedTWD = pendingSum(mine.filter(r => r.from !== user!.id))
  // Money going out and coming in is never added together
  const netAmounts = settled ? ['—']
    : !waiting ? [money(Math.abs(myNet))]
    : sentTWD > 0 && receivedTWD > 0 ? [`付出 ${money(sentTWD)}`, `收到 ${money(receivedTWD)}`]
    : [money(sentTWD + receivedTWD)]

  const pendingReceivers = expenseRows.filter(e => e.kind === 'settlement')
    .flatMap(e => e.expense_splits.filter(s => s.approval_status === 'pending').map(s => s.user_id))

  // 副標:有值才顯示,用 · 串接(匯率僅外幣帳本)
  const metaSuffix = [
    members.length > 0 ? `${members.length} 人` : '',
    trip.foreign_currency ? `1 ${trip.foreign_currency} = ${trip.exchange_rate} TWD` : '',
  ].filter(Boolean).join(' · ')
  const subtitle = [formatTripDateRange(trip.start_date, trip.end_date), metaSuffix].filter(Boolean).join(' · ')

  async function updateRate(formData: FormData) {
    'use server'
    const rate = parseFloat(formData.get('rate') as string)
    await updateExchangeRateAction(id, rate)
  }

  return (
    <main className="max-w-lg mx-auto px-5 py-7">
      {/* Header */}
      <div className="mb-5">
        <Link
          href="/trips"
          className="inline-flex items-center gap-1.5 text-[13px] text-ink-3 hover:text-ink-2 mb-4 transition-colors py-1.5"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M19 12H5M12 19l-7-7 7-7" />
          </svg>
          帳本
        </Link>

        <div className="flex items-start justify-between gap-2">
          <div className="flex items-start gap-3 min-w-0">
            <LedgerTypeIcon type={trip.type} size={42} />
            {isCreator ? (
              <EditTripInfoButton
                tripId={id}
                initialName={trip.name}
                initialType={trip.type}
                initialStartDate={trip.start_date}
                initialEndDate={trip.end_date}
                metaSuffix={metaSuffix}
              />
            ) : (
              <div>
                <h1 className="text-[23px] font-bold tracking-tight text-ink leading-snug">{trip.name}</h1>
                {subtitle && <p className="text-[12.5px] text-ink-3 mt-0.5">{subtitle}</p>}
              </div>
            )}
          </div>
          {isCreator && (
            <DeleteTripButton
              action={deleteTripAction.bind(null, id) as (formData: FormData) => Promise<void>}
              label="刪除帳本"
              iconOnly
            />
          )}
        </div>
      </div>

      {/* 結算入口:直接預告你的淨額 */}
      <Link
        href={`/trips/${id}/balance`}
        className="flex items-center justify-between bg-white rounded-2xl shadow-card hover:shadow-card-hover transition-shadow px-4 py-3.5"
      >
        <div className="flex flex-col gap-0.5">
          <span className="text-[11.5px] text-ink-3">目前結算 · {netWord}</span>
          {netAmounts.map(amount => (
            <span key={amount} className={`text-xl font-bold font-mono tabular-nums ${netClass}`}>{amount}</span>
          ))}
          {leftoverText && <span className="text-[11.5px] text-ink-3">{leftoverText}</span>}
        </div>
        <span className="inline-flex items-center gap-1 text-[13px] font-semibold text-accent">
          結算帳目
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M9 18l6-6-6-6" />
          </svg>
        </span>
      </Link>

      {/* 每日支出(點長條跳到該日明細)。無日期帳本清單不分組,長條沒有可跳的錨點,整張圖不顯示。 */}
      {(trip.start_date || trip.end_date) && (
        <DailySpendChart
          expenses={countedRows
            .filter(e => e.kind === 'expense')
            .map(e => ({ paid_at: e.paid_at, amount: e.amount, currency: e.currency }))}
          exchangeRate={trip.exchange_rate ?? 1}
          startDate={trip.start_date}
          endDate={trip.end_date}
        />
      )}

      {/* 成員 + 邀請 / 新增臨時成員 */}
      <TripMembers tripId={id} members={members} currentUserId={user!.id} exchangeRate={trip.exchange_rate} inviteUrl={inviteUrl} creatorId={trip.created_by} canManage={canManage} pendingReceivers={pendingReceivers} photos={photos} bindings={bindings ?? []} />

      {/* 匯率(安靜的工具列)。純 TWD 帳本收成一行「開啟外幣記帳」;外幣帳本無費用時可連幣別一起改，
          有費用後幣別鎖定，只改匯率。 */}
      {foreignRates ? (
        <TripCurrencyEditor
          tripId={id}
          currency={trip.foreign_currency as ForeignCurrency | null}
          rate={trip.exchange_rate}
          rates={foreignRates}
        />
      ) : (trip.foreign_currency && (
        <form action={updateRate} className="flex items-center gap-1.5 text-xs text-ink-3 mt-3">
          <span>匯率 1 {trip.foreign_currency} =</span>
          <input
            name="rate"
            type="number"
            step="0.0001"
            defaultValue={trip.exchange_rate!}
            className="w-20 bg-fill border-0 rounded-md px-2 py-1 text-xs text-ink text-right font-mono tabular-nums focus:outline-none focus:ring-2 focus:ring-accent/35"
          />
          <span>TWD</span>
          <button type="submit" className="ml-1 text-accent hover:text-accent-deep text-xs font-medium transition-colors">更新</button>
        </form>
      ))}

      {/* Expenses */}
      <section className="mt-7">
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-[13px] font-semibold text-ink-2">
            費用明細 <span className="font-normal text-ink-4">· {expenseRows.length} 筆</span>
          </h2>
          <div className="flex items-center gap-2">
            <Link
              href={`/trips/${id}/activity`}
              aria-label="編輯紀錄"
              className="p-2 rounded-lg text-ink-4 hover:text-ink-2 hover:bg-fill transition-colors"
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 12a9 9 0 1 0 2.6-6.4L3 8" />
                <path d="M3 3v5h5" />
                <path d="M12 7v5l3 2" />
              </svg>
            </Link>
            <AddExpenseModal tripId={id} members={members} currentUserId={user!.id} foreignCurrency={trip.foreign_currency} compact />
          </div>
        </div>
        {expenseRows.length === 0 && (
          <p className="text-center text-sm text-ink-4 py-10">還沒有費用，點「記一筆」開始</p>
        )}
        <ExpenseList
          tripId={id}
          expenses={expenseRows}
          members={members}
          currentUserId={user!.id}
          exchangeRate={trip.exchange_rate}
          foreignCurrency={trip.foreign_currency}
          groupByDate={!!(trip.start_date || trip.end_date)}
        />
      </section>
    </main>
  )
}
