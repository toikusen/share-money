import { useEffect, useState, useSyncExternalStore } from 'react'
import Link from 'next/link'
import { TripList } from '@/components/trips/TripList'
import { ForgetLedgerView } from '@/components/expenses/ForgetLedgerView'
import type { AppTrips } from '@/lib/app-ledger'
import { device, session } from './boot'
import { native, type Permission } from './native'

export function Trips({ data }: { data: AppTrips }) {
  return (
    <main className="mx-auto flex min-h-[inherit] max-w-lg flex-col px-[20px] pt-4 pb-[max(1.5rem,env(safe-area-inset-bottom))]">
      <ForgetLedgerView />
      <Link href="/review" className="mb-4 flex min-h-12 items-center justify-between gap-3 rounded-xl bg-white px-4 py-2 text-base font-semibold text-accent-deep shadow-card">
        待確認還款
        {data.pending > 0 && <span className="min-w-6 rounded-full bg-owe/10 px-2 py-0.5 text-center font-mono tabular-nums text-owe">{data.pending}<span className="sr-only"> 筆</span></span>}
      </Link>
      {data.trips.length === 0
        ? <p className="py-16 text-center text-base text-ink-2 text-pretty">還沒有帳本。請先到網站建立，再回來這裡記帳。</p>
        : <TripList trips={data.trips} />}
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
