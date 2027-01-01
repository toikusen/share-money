import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react'
import { noticeWords } from '@/components/pwa/StaleNote'
import { TripList } from '@/components/trips/TripList'
import { dayKey, formatExpenseTime, shortDay } from '@/lib/utils/datetime'
import { pageRefresh } from '@/lib/utils/refresh'
import { Balance } from './Balance'
import { keeping } from './boot'
import { isKept, type Found } from './keeping'
import { Ledger } from './Ledger'
import { Message } from './Message'
import { createReading, offline } from './offline'

const reading = createReading(keeping)

/** "12/31 21:05": when the server was asked. It is never older than a week, so there is no year. */
export function timeOf(at: number, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone): string {
  const time = new Date(at)
  return `${shortDay(dayKey(time, timeZone))} ${formatExpenseTime(time.toISOString(), timeZone)}`
}

/** Instead of a page that is not there while the server cannot be reached: what it said the last time, only to look at. */
export function Offline({ path }: { path: string }) {
  const found = useSyncExternalStore(reading.subscribe, () => reading.at(path))
  const changes = useSyncExternalStore(keeping.subscribe, keeping.changes)
  const [busy, setBusy] = useState(false)
  const name = found && found !== 'locked' && 'ledger' in found.page ? found.page.ledger.trip.name : ''

  useLayoutEffect(() => offline.enter(name), [name])
  useEffect(() => {
    const look = () => { if (document.visibilityState === 'visible') void reading.look(path) }
    look()
    // It may be too old by now, or the phone is not locked any more.
    document.addEventListener('visibilitychange', look)
    return () => document.removeEventListener('visibilitychange', look)
  }, [path, changes])

  async function retry() {
    setBusy(true)
    await Promise.all([pageRefresh.retry(), reading.look(path)])
    setBusy(false)
  }
  return <OfflinePage path={path} found={found} busy={busy} retry={() => void retry()} />
}

/**
 * Nothing in here sends anything. Whatever could is left out, not hidden: some of
 * it asks the server by itself as soon as it is there (useForgetRecorded).
 */
export function OfflinePage({ path, found, busy = false, retry }: { path: string; found: Found | undefined; busy?: boolean; retry: () => void }) {
  if (!isKept(path)) return <Message action={retry}>現在連不上。這一頁要連線才看得到。</Message>
  if (found === undefined) return <Message>載入中…</Message>
  if (found === 'locked') return <Message action={retry}>現在連不上，也讀不到上次的資料。請先把手機解鎖，再試一次。</Message>
  const page = found?.page
  if (!found || !page || !('trips' in page || 'ledger' in page)) return <Message action={retry}>現在連不上，還沒有載入。</Message>
  const time = timeOf(found.at)
  return (
    <div className="flex h-dvh flex-col">
      <div role="status" className="shrink-0 border-b border-edge bg-white">
        <div className="mx-auto flex max-w-lg flex-wrap items-center justify-end gap-1 py-1.5 pl-5 pr-2">
          <p className={`${noticeWords} text-[.9375rem] font-medium text-ink text-pretty`}>現在連不上。這是 {time} 的資料，只能看，不能記。</p>
          <button type="button" onClick={retry} disabled={busy} className="min-h-11 shrink-0 rounded-lg px-3 text-base font-semibold text-accent-deep disabled:opacity-50">{busy ? '重試中…' : '再試一次'}</button>
        </div>
      </div>
      {/* Scrolls by itself, so that the headings of the years stop below the line above. */}
      <div key={path} className="min-h-0 flex-1 overflow-y-auto">
        {'trips' in page ? <KeptTrips trips={page.trips.trips} />
          : path.endsWith('/balance') ? <Balance data={page.ledger} keptAt={time} />
            : <Ledger data={page.ledger} readOnly />}
      </div>
    </div>
  )
}

const KeptTrips = ({ trips }: { trips: React.ComponentProps<typeof TripList>['trips'] }) => (
  <main className="mx-auto max-w-lg px-[20px] pt-4 pb-[max(1.5rem,env(safe-area-inset-bottom))]">
    {trips.length === 0 ? <p className="py-16 text-center text-base text-ink-2">那時還沒有帳本。</p> : <TripList trips={trips} />}
  </main>
)
