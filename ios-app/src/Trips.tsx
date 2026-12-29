import { useEffect, useState, useSyncExternalStore } from 'react'
import { TripCard } from '@/components/trips/TripCard'
import { ForgetLedgerView } from '@/components/expenses/ForgetLedgerView'
import type { AppTrips } from '@/lib/app-ledger'
import type { Trip } from '@/types/database'
import { device, session } from './boot'
import { native, type Permission } from './native'

export function Trips({ data }: { data: AppTrips }) {
  return (
    <main className="mx-auto flex min-h-[inherit] max-w-lg flex-col px-5 pt-4 pb-[max(1.5rem,env(safe-area-inset-bottom))]">
      <ForgetLedgerView />
      {data.trips.length === 0
        ? <p className="py-16 text-center text-base text-ink-2 text-pretty">還沒有帳本。請先到網站建立，再回來這裡記帳。</p>
        : <div className="flex flex-col gap-2.5">{data.trips.map(trip => <TripCard key={trip.id} trip={trip as Trip & typeof trip} currentUserId={data.me} />)}</div>}
      <Account />
    </main>
  )
}

const buttonClass = 'min-h-12 w-full rounded-xl bg-white text-base font-semibold text-accent-deep shadow-card disabled:opacity-50'

/** Not in the trial: it is not allowed to get notices, so they could never be switched on. */
function Notices() {
  const notices = useSyncExternalStore(device.subscribe, device.getState)
  const [permission, setPermission] = useState<Permission | null>(null)
  useEffect(() => { native.noticePermission().then(({ state }) => setPermission(state), () => {}) }, [notices])

  async function allow() {
    const { state } = await native.askForNotices()
    setPermission(state)
    const login = session.id()
    if (state === 'granted' && login) void device.start(login)
  }

  return (
    <>
      {permission === 'prompt' && <button type="button" onClick={allow} className={buttonClass}>開啟通知</button>}
      {permission === 'denied' && <p className="text-center text-sm text-ink-3">通知已關閉，可以到 iPhone 的「設定」打開。</p>}
      {permission === 'granted' && (
        <p role="status" className="text-center text-sm text-ink-3">
          {notices === 'on' ? '通知已開啟' : notices === 'refused' ? '這支手機的通知沒有設定好，請登出後重新登入。' : '通知還沒有設定好，會自動再試。'}
        </p>
      )}
    </>
  )
}

function Account() {
  const [leaving, setLeaving] = useState(false)
  return (
    <section aria-label="這支手機" className="mt-auto flex flex-col gap-2.5 pt-10">
      {!__TRIAL__ && <Notices />}
      <button type="button" disabled={leaving} onClick={() => { setLeaving(true); void session.signOut() }} className={buttonClass}>{leaving ? '登出中…' : '登出'}</button>
    </section>
  )
}
