import { ActivityTimeline } from '@/components/trips/ActivityTimeline'
import type { AppActivity } from '@/lib/app-ledger'

export function Activity({ data: { me, trip, names, rows } }: { data: AppActivity }) {
  return (
    <main className="mx-auto max-w-lg px-5 pt-4 pb-[max(2rem,env(safe-area-inset-bottom))]">
      <p className="mb-5 text-sm text-ink-3 wrap-anywhere">{trip.name} · 最近 {rows.length} 筆異動</p>
      <ActivityTimeline rows={rows} tripId={trip.id} me={me} nameOf={id => names[id] ?? '未知成員'} />
    </main>
  )
}
