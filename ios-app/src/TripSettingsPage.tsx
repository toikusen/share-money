import { useState } from 'react'
import { ManagerSettings } from '@/components/trips/ManagerSettings'
import { TripSettingsForms } from '@/components/trips/TripSettings'
import type { AppTripSettings } from '@/lib/app-ledger'
import type { ForeignCurrency } from '@/types/database'
import { leave } from './stand-ins/next-navigation'

/** 帳本設定: everything about the ledger itself that the caller may change. */
export function TripSettingsPage({ data }: { data: AppTripSettings }) {
  const { trip, versions, isCreator, rates, accounts } = data
  const [managers, setManagers] = useState(false)
  return (
    <main className="mx-auto max-w-lg px-[20px] pt-4 pb-[max(2rem,env(safe-area-inset-bottom))] text-ink">
      <div className="flex flex-col gap-5 rounded-2xl bg-white p-5 shadow-card">
        <TripSettingsForms
          tripId={trip.id}
          name={trip.name}
          hidden={(trip as { hidden?: boolean }).hidden}
          type={trip.type}
          startDate={trip.start_date}
          endDate={trip.end_date}
          isCreator={isCreator}
          foreignCurrency={trip.foreign_currency as ForeignCurrency | null}
          exchangeRate={trip.exchange_rate}
          rates={rates}
          versions={versions}
          onSaved={() => leave(`/trips/${trip.id}/settings`)}
          onManagers={() => setManagers(true)}
        />
      </div>
      {managers && <ManagerSettings tripId={trip.id} members={accounts} onClose={() => setManagers(false)} />}
    </main>
  )
}
