import Link from 'next/link'
import { TripList } from '@/components/trips/TripList'
import { ForgetLedgerView } from '@/components/expenses/ForgetLedgerView'
import { PasteInvite } from './Join'
import type { AppTrips } from '@/lib/app-ledger'
import { isUnnamed } from './people'
import { AskForNotices } from './Settings'
import { appleState } from './sign-in'
import { useSyncExternalStore } from 'react'

export function Trips({ data }: { data: AppTrips }) {
  const { naming } = useSyncExternalStore(appleState.subscribe, appleState.get, appleState.get)
  return (
    <main className="mx-auto flex min-h-[inherit] max-w-lg flex-col px-[20px] pt-4 pb-[max(1.5rem,env(safe-area-inset-bottom))]">
      <ForgetLedgerView />
      <div className="mb-3 flex gap-3">
        <Link href="/trips/new" className="flex min-h-12 flex-1 items-center justify-center rounded-xl bg-accent px-4 py-2 text-base font-semibold text-white">新帳本</Link>
        <Link href="/settings" className="flex min-h-12 items-center justify-center rounded-xl bg-white px-5 py-2 text-base font-semibold text-accent-deep shadow-card">設定</Link>
      </div>
      <Link href="/review" className="mb-4 flex min-h-12 items-center justify-between gap-3 rounded-xl bg-white px-4 py-2 text-base font-semibold text-accent-deep shadow-card">
        待確認還款
        {data.pending > 0 && <span className="min-w-6 rounded-full bg-owe/10 px-2 py-0.5 text-center font-mono tabular-nums text-owe">{data.pending}<span className="sr-only"> 筆</span></span>}
      </Link>
      {isUnnamed(data.me, data.name) && !naming && (
        <Link href="/settings" className="mb-4 block rounded-xl bg-white px-4 py-3 text-base text-ink-2 text-pretty shadow-card">
          朋友現在看到的你是「{data.name}」。<span className="font-semibold text-accent-deep">改成你的名字</span>
        </Link>
      )}
      {!__TRIAL__ && <AskForNotices />}
      {data.trips.length === 0
        ? <p className="py-16 text-center text-base text-ink-2 text-pretty">還沒有帳本。可以建一本新的，或在下面貼上別人給你的邀請連結。</p>
        : <TripList trips={data.trips} />}
      <PasteInvite />
    </main>
  )
}
