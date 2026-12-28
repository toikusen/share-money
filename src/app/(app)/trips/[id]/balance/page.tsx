import { createClient, getAuthUser } from '@/lib/supabase/server'
import { notFound } from 'next/navigation'
import Link from 'next/link'
import { loadTripPhotos } from '@/lib/avatars'
import { approxForeign, usableRate } from '@/lib/utils/currency'
import { needsRate } from '@/lib/utils/daily-spend'
import { buildSettlementView, type LedgerRecord, type SettlementRow } from '@/lib/utils/settlement-view'
import { actionClass, MyTransfer, StatusCard, type Person } from '@/components/balance/SettlementCards'
import { FlowSection } from '@/components/balance/FlowSection'
import { RateWarning } from '@/components/balance/RateWarning'
import { CalculationSection, PaymentHistorySection } from '@/components/balance/SettlementDetails'
import { RecordSettlementButton } from '@/components/balance/RecordSettlementButton'
import { LedgerTypeIcon } from '@/components/trips/LedgerTypeIcon'

type MemberProfile = { id: string; display_name: string; offline_trip_id: string | null }

export default async function BalancePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const supabase = await createClient()

  const [user, { data: trip, error: tripError }, { data: memberships, error: membershipsError }, { data: expenseRecords, error: expensesError }, { data: paymentAccounts }, photos] =
    await Promise.all([
      getAuthUser(),
      supabase.from('trips').select('*').eq('id', id).single(),
      supabase.from('trip_members').select('user_id, profiles(id, display_name, offline_trip_id)').eq('trip_id', id),
      supabase
        .from('expenses')
        .select('id, title, amount, currency, paid_by, paid_at, created_at, kind, expense_splits(expense_id, user_id, amount, approval_status)')
        .eq('trip_id', id),
      supabase.rpc('get_trip_payment_accounts', { p_trip_id: id }),
      loadTripPhotos(supabase, id),
    ])
  const meId = user!.id

  // 收款帳戶拿不到就當沒分享,不影響結算頁其他功能
  const accountOf = new Map(
    ((paymentAccounts ?? []) as { user_id: string; bank_code: string; account_number: string; account_holder: string | null }[])
      .map(a => [a.user_id, a])
  )

  if (tripError && tripError.code !== 'PGRST116') {
    console.error('Failed to load trip for balance', { tripId: id, error: tripError })
    throw new Error('無法載入帳本')
  }
  if (!trip) notFound()

  if (membershipsError) {
    console.error('Failed to load trip members for balance', { tripId: id, error: membershipsError })
    throw new Error('無法載入帳本成員')
  }

  if (expensesError) {
    console.error('Failed to load expenses for balance', { tripId: id, error: expensesError })
    throw new Error('無法載入費用明細')
  }

  const profiles = new Map(
    (memberships ?? []).map(m => m.profiles as unknown as MemberProfile).map(p => [p.id, p])
  )
  const personOf = (userId: string): Person => ({
    id: userId,
    name: profiles.get(userId)?.display_name ?? '未知成員',
    guest: !!profiles.get(userId)?.offline_trip_id,
    self: userId === meId,
    photo: photos[userId] ?? null,
  })

  // 純 TWD 帳本沒有匯率;用 1 數學上等價(金額本來就是 TWD)
  const exchangeRate = usableRate(trip.exchange_rate)
  const view = buildSettlementView({
    records: (expenseRecords ?? []) as LedgerRecord[],
    memberIds: [...profiles.keys()],
    meId,
    foreignCurrency: trip.foreign_currency,
    exchangeRate: trip.exchange_rate,
  })

  const estimate = (amountTWD: number) =>
    trip.foreign_currency ? approxForeign(amountTWD, trip.foreign_currency, exchangeRate) : null

  const canRecord = (row: SettlementRow) =>
    row.remainingTWD > 0 && (row.from === meId || personOf(row.from).guest)

  const recordButton = (row: SettlementRow) => {
    if (!canRecord(row)) return null
    const from = personOf(row.from)
    const to = personOf(row.to)
    return (
      <RecordSettlementButton
        tripId={id}
        currentUserId={user!.id}
        toUserId={to.id}
        toName={to.name}
        {...(from.self ? {} : { fromUserId: from.id, fromName: from.name })}
        suggestedTWD={row.remainingTWD}
        foreignCurrency={trip.foreign_currency}
        exchangeRate={exchangeRate}
        recipientAccount={from.self ? accountOf.get(to.id) ?? null : null}
        autoApproved={from.guest || to.guest}
        className={actionClass}
      />
    )
  }

  const iAmAskedToPay = view.mine.some(r => r.from === meId && canRecord(r))
  // Sent someone more than the current pairing asks for (it changed since): once
  // they confirm, I owe the others less, so paying now could mean paying twice.
  const waitFor = [...new Set(view.mine.filter(r => r.from === meId).flatMap(r => r.waitFor))]
  const waitFirst = waitFor.length > 0
  // Somebody sent me more than the pairing asks for: what I still get changes too
  const overReceived = view.mine.some(r => r.to === meId && r.remainingTWD > 0) ? view.mine.filter(r => r.to === meId && r.overTWD > 0) : []

  return (
    <main className="mx-auto max-w-lg px-5 pt-2.5 pb-8 text-ink">
      <div className="flex flex-wrap items-center justify-between gap-x-[18px] gap-y-1.5">
        <Link
          href={`/trips/${id}`}
          className="-ml-1 inline-flex min-h-11 items-center gap-1.5 rounded-lg px-1 font-semibold text-accent-deep focus-visible:outline-2 focus-visible:outline-accent"
        >
          <svg viewBox="0 0 11 20" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true" className="h-5 w-[11px]">
            <path d="M10 1L1 10L10 19" />
          </svg>
          返回帳本
        </Link>
        <span className="flex min-w-0 items-center gap-[9px] text-lg font-bold">
          <LedgerTypeIcon type={trip.type} size={34} />
          <span className="min-w-0 wrap-anywhere">{trip.name}</span>
        </span>
      </div>

      <h1 className="pt-2.5 pb-3 text-[1.45rem] font-bold leading-normal">結算</h1>
      {needsRate((expenseRecords ?? []) as LedgerRecord[], trip.exchange_rate) && <RateWarning />}

      <div className="rounded-2xl border border-edge bg-white px-[18px]">
        {waitFirst && (
          <p className="border-b border-edge py-4 text-center text-[1.0625rem] text-ink text-pretty wrap-anywhere">
            你付給{waitFor.map(to => personOf(to).name).join('、')}的錢還在等確認，請等確認後再付其他款項，以免多付。
          </p>
        )}
        {overReceived.length > 0 && (
          <p className="border-b border-edge py-4 text-center text-[1.0625rem] text-ink text-pretty wrap-anywhere">
            {overReceived.map(r => personOf(r.from).name).join('、')}付給你的錢還在等你確認。確認後會重新計算，付款對象和金額可能會變。
          </p>
        )}
        {view.status === 'open' ? (
          <ul>
            {view.mine.map(row => (
              <MyTransfer key={`${row.from}>${row.to}`} row={row} personOf={personOf} estimate={estimate} action={recordButton(row)} />
            ))}
          </ul>
        ) : view.status === 'allSettled' ? (
          <StatusCard people={[...profiles.keys()].map(personOf)} title="大家都結清了">這本帳沒有未付或待確認的款項。</StatusCard>
        ) : view.status === 'meSettled' ? (
          <StatusCard people={[personOf(meId)]} title="你已經結清了">你沒有要付或要收的錢。</StatusCard>
        ) : view.hasExcludedExpenses ? (
          <StatusCard people={null} title="目前沒有算進結算的費用">曾被拒絕的費用不會算進來，請記這筆帳的人修改後再存一次。</StatusCard>
        ) : (
          <StatusCard people={null} title="還沒有費用">記下第一筆費用後，這裡會列出誰要給誰多少錢。</StatusCard>
        )}
        {view.leftoverText && (
          <p className="border-t border-edge py-4 text-center text-[1.0625rem] text-ink-2 text-pretty">{view.leftoverText}</p>
        )}
      </div>

      {iAmAskedToPay && !waitFirst && (
        <p className="pt-3.5 text-center text-base text-ink-2 text-pretty">請先自行付款，這裡只做記錄。</p>
      )}

      {/* My own single transfer is all there is to say then, and it is above */}
      {(view.others.length > 0 || view.mine.length > 1) && (
        <FlowSection rows={[...view.mine, ...view.others]} everyone={view.breakdowns.map(b => b.userId)} meId={meId} personOf={personOf} />
      )}

      {(view.status !== 'empty' || view.payments.length > 0) && (
        <div className="mt-6">
          <CalculationSection
            breakdowns={view.breakdowns}
            payments={view.payments}
            totalSpendTWD={view.totalSpendTWD}
            personOf={personOf}
            foreignCurrency={trip.foreign_currency}
            exchangeRate={exchangeRate}
          />
          <PaymentHistorySection payments={view.payments} personOf={personOf} />
        </div>
      )}
    </main>
  )
}
