import { Component, useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { StaleText, useDataState, useSavedUnseen } from '@/components/pwa/StaleNote'
import { RefreshOnFocus } from '@/components/realtime/RefreshOnFocus'
import { linkAsked } from '@/lib/link-asked'
import { pageRefresh } from '@/lib/utils/refresh'
import { Activity } from './Activity'
import { Balance } from './Balance'
import { device, session } from './boot'
import { deletion, forgetWhatWasTyped } from './deletion'
import { Claim, ClaimAgain, Join, LinkGone, wasClaimed } from './Join'
import { Ledger } from './Ledger'
import { native } from './native'
import { Members } from './Members'
import { NewTrip } from './NewTrip'
import { Review } from './Review'
import { isInApp } from './routes'
import { Settings } from './Settings'
import { OPEN_WINDOW, Shell } from './Shell'
import { SignIn } from './SignIn'
import { checkApple, finishApple } from './sign-in'
import { pageAt, showLatest, subscribePages, forgetPages } from './stand-ins/app-update'
import { forgetPictures } from './stand-ins/next-image'
import { leave, usePathname, useRouter } from './stand-ins/next-navigation'
import { createTaps } from './taps'
import { Trips } from './Trips'
import { TripSettingsPage } from './TripSettingsPage'
import './app.css'

const big = 'mx-auto mt-4 flex min-h-12 items-center rounded-xl bg-accent px-6 text-base font-semibold text-white disabled:opacity-50'

function Message({ children, action, label = '再試一次' }: { children: React.ReactNode; action?: () => void; label?: string }) {
  return (
    <main className="px-6 pt-[30vh] text-center text-[1.0625rem] text-ink-2 text-pretty">
      <p role="status">{children}</p>
      {action && <button type="button" onClick={action} className={big}>{label}</button>}
    </main>
  )
}

/** 「已經記到了，但畫面還沒更新」 on the page; forms have their own (StaleNoteInForm). */
function Notice() {
  const data = useDataState()
  useSavedUnseen()
  return (
    <div data-app-update={data !== 'fresh' || undefined} role="status">
      {data !== 'fresh' && (
        <div className="fixed inset-x-0 bottom-0 z-40 px-4 pb-[calc(1rem+env(safe-area-inset-bottom))]">
          <div className="mx-auto flex max-w-lg flex-wrap items-center justify-end gap-1 rounded-2xl border border-edge bg-white py-2 pl-4 pr-1.5">
            <StaleText />
          </div>
        </div>
      )}
    </div>
  )
}

function Pages({ path }: { path: string }) {
  const page = useSyncExternalStore(subscribePages, () => pageAt(path))
  const data = useDataState()
  const router = useRouter()

  useEffect(() => { window.scrollTo(0, 0); void pageRefresh.request(showLatest) }, [path])

  if (!page) return data === 'fresh' ? <Message>載入中…</Message> : <Message action={() => void pageRefresh.retry()}>現在連不上，還沒有載入。</Message>
  const token = path.split('/')[2], me = session.getState().user
  if ('gone' in page && /^\/(join|claim)\//.test(path)) return me && wasClaimed(me, token) ? <ClaimAgain user={me} token={token} /> : <LinkGone text={page.gone} />
  if ('gone' in page) return <Message action={() => router.replace('/trips')} label="回到帳本清單">{page.gone}</Message>
  // One ledger never takes over the open form or the tab of another.
  if ('ledger' in page) return path.endsWith('/balance') ? <Balance key={path} data={page.ledger} /> : <Ledger key={path} data={page.ledger} />
  if ('activity' in page) return <Activity data={page.activity} />
  if ('members' in page) return <Members key={path} data={page.members} />
  if ('tripSettings' in page) return <TripSettingsPage key={path} data={page.tripSettings} />
  if ('settings' in page) return <Settings data={page.settings} />
  if ('newTrip' in page) return <NewTrip data={page.newTrip} />
  if ('join' in page) return <Join key={path} data={page.join} token={token} />
  if ('claim' in page) return <Claim key={path} data={page.claim} token={token} />
  return 'review' in page ? <Review data={page.review} /> : <Trips data={page.trips} />
}

function titleOf(path: string): string {
  if (path === '/trips') return '我的帳本'
  if (path === '/review') return '待確認還款'
  if (path === '/settings') return '設定'
  if (path === '/trips/new') return '新帳本'
  if (/^\/(join|claim)\//.test(path)) return '加入帳本'
  if (path.endsWith('/balance')) return '結算'
  if (path.endsWith('/activity')) return '操作紀錄'
  if (path.endsWith('/members')) return '成員'
  if (path.endsWith('/settings')) return '帳本設定'
  const page = pageAt(path)
  return page && 'ledger' in page ? page.ledger.trip.name : ''
}

function App() {
  const { phase, user } = useSyncExternalStore(session.subscribe, session.getState)
  const path = usePathname()
  const title = useSyncExternalStore(subscribePages, () => titleOf(path))
  /** Whoever was signed in last: an ended login keeps their page and what they typed */
  const inside = phase === 'signedIn' || phase === 'expired'
  const goBack = useCallback(() => leave(path), [path])

  return (
    <>
      <Shell title={inside ? title : ''} back={inside && path !== '/trips' ? goBack : null} />
      {(phase === 'starting') && <Message>載入中…</Message>}
      {phase === 'locked' && <Message action={() => void session.start()}>現在讀不到登入資料。請先把手機解鎖，再試一次。</Message>}
      {inside && <div key={user} className="min-h-dvh"><Pages path={path} /><Notice /><RefreshOnFocus /></div>}
      {(phase === 'signedOut' || phase === 'expired') && <SignIn again={phase === 'expired'} />}
    </>
  )
}

class Safe extends Component<{ children: React.ReactNode }, { broken: boolean }> {
  state = { broken: false }
  static getDerivedStateFromError = () => ({ broken: true })
  render() {
    return this.state.broken ? <Message action={() => window.location.reload()} label="重新打開">畫面出了問題。已經送出的內容不會因此消失。</Message> : this.props.children
  }
}

/** Follows the login: whose data is shown, and whose notices this phone gets. */
function followLogin() {
  let last = session.getState(), lastId: string | null = null
  session.subscribe(() => {
    const now = session.getState(), id = session.id(), before = last
    last = now
    if (now.user !== before.user || now.phase === 'signedOut') { forgetPages(); forgetPictures() }
    if (before.user && now.user !== before.user) linkAsked.forgetAll()
    // Deleted without an answer, and now the login is gone: asking to sign in again would make a new, empty account.
    if (now.phase === 'expired' && deletion.get() === 'sent') { forgetWhatWasTyped(); void session.signOut(); return }
    if (now.phase === 'signedIn' && (before.phase === 'signedOut' || before.phase === 'expired')) deletion.set(null)
    if (now.phase === 'signedOut' && window.location.hash) window.history.replaceState('first', '', '#/trips')
    if (now.phase === 'signedOut' || now.phase === 'expired') { lastId = null; deletion.setTried(false); void device.stop(); return }
    if (now.phase !== 'signedIn' || !id || id === lastId) return
    lastId = id
    void finishApple()
    void checkApple()
    if (before.phase === 'expired' && before.user === now.user) void pageRefresh.request(showLatest)
    void native.noticePermission().then(({ state }) => {
      if (session.id() !== id) return
      if (state === 'granted') void device.start(id)
      else taps.drop()
    }, () => taps.drop())
  })
}

const taps = createTaps({
  session,
  device,
  open(url) {
    if (isInApp(url) && url !== '/trips') window.location.hash = url
    else if (url.startsWith('/') && url !== '/trips') window.open(__SITE__ + url, '_blank')
  },
  refresh: () => void pageRefresh.request(showLatest),
  view: () => `${window.location.hash} ${!!document.querySelector(OPEN_WINDOW)}`,
})

/** Unlike the website's tab an app is closed all the time, by iOS too: what was sent without an answer has to survive that. */
function keepWhatWasSent() {
  Object.defineProperty(window, 'sessionStorage', { configurable: true, value: window.localStorage })
}

function Root() {
  const [ready, setReady] = useState(false)
  useEffect(() => {
    const stop = pageRefresh.watch()
    const again = () => { if (document.visibilityState === 'visible') { device.retry(); void session.finishLeaving(); void finishApple(); void checkApple() } }
    document.addEventListener('visibilitychange', again)
    window.addEventListener('online', again)
    const revoked = native.addListener('appleRevoked', () => void checkApple())
    const notices = native.addListener('notice', taps.arrived)
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setReady(true)
    void session.start()
    return () => { stop(); document.removeEventListener('visibilitychange', again); window.removeEventListener('online', again); void notices.then(n => n.remove()); void revoked.then(n => n.remove()) }
  }, [])
  return ready && <App />
}

keepWhatWasSent()
followLogin()
if (!window.location.hash) window.history.replaceState('first', '', '#/trips')
createRoot(document.getElementById('app')!).render(<Safe><Root /></Safe>)
