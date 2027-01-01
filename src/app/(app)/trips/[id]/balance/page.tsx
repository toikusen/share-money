import { createClient, getAuthUser } from '@/lib/supabase/server'
import { notFound } from 'next/navigation'
import Link from 'next/link'
import { loadTripPhotos } from '@/lib/avatars'
import { readLedger } from '@/lib/ledger'
import { needsRate } from '@/lib/utils/daily-spend'
import { goneIds } from '@/lib/utils/member-merge'
import { buildSettlementView, type LedgerRecord } from '@/lib/utils/settlement-view'
import { BalanceBody } from '@/components/balance/BalanceBody'
import type { Person } from '@/components/balance/SettlementCards'
import { LedgerTypeIcon } from '@/components/trips/LedgerTypeIcon'
import type { Trip } from '@/types/database'

type MemberProfile = { id: string; display_name: string; offline_trip_id: string | null; deleted_at: string | null }

const COLUMNS = {
  trip: '*',
  members: 'user_id, profiles(id, display_name, offline_trip_id, deleted_at)',
  expenses: 'id, title, amount, currency, paid_by, created_by, paid_at, created_at, kind, expense_splits(expense_id, user_id, amount, approval_status)',
}

export default async function BalancePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const supabase = await createClient()

  const [user, ledger, { data: paymentAccounts }, photos] =
    await Promise.all([
      getAuthUser(),
      readLedger<Trip, { profiles: MemberProfile }, LedgerRecord>(supabase, id, COLUMNS).catch(error => {
        console.error('Failed to load the ledger for balance', { tripId: id, error })
        throw new Error('無法載入帳本')
      }),
      supabase.rpc('get_trip_payment_accounts', { p_trip_id: id }),
      loadTripPhotos(supabase, id),
    ])
  const meId = user!.id

  // 收款帳戶拿不到就當沒分享,不影響結算頁其他功能
  const accountOf = new Map(
    ((paymentAccounts ?? []) as { user_id: string; bank_code: string; account_number: string; account_holder: string | null }[])
      .map(a => [a.user_id, a])
  )

  if (!ledger) notFound()
  const { trip, members, expenses: records } = ledger

  const profiles = new Map(members.map(m => [m.profiles.id, m.profiles]))
  const personOf = (userId: string): Person => ({
    id: userId,
    name: profiles.get(userId)?.display_name ?? '未知成員',
    guest: !!profiles.get(userId)?.offline_trip_id,
    self: userId === meId,
    photo: photos[userId] ?? null,
  })

  const view = buildSettlementView({
    records,
    memberIds: [...profiles.keys()],
    meId,
    foreignCurrency: trip.foreign_currency,
    exchangeRate: trip.exchange_rate,
    gone: goneIds([...profiles.values()]),
  })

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
      <BalanceBody trip={trip} view={view} meId={meId} everyone={[...profiles.keys()]} personOf={personOf} rateMissing={needsRate(records, trip.exchange_rate)} accountOf={accountOf} />
    </main>
  )
}
