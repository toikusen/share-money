import { Component, useCallback, useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { noticeWords, StaleText, useDataState, useSavedUnseen } from '@/components/pwa/StaleNote'
import { RefreshOnFocus } from '@/components/realtime/RefreshOnFocus'
import { linkAsked } from '@/lib/link-asked'
import { pageRefresh } from '@/lib/utils/refresh'
import { Activity } from './Activity'
import { Balance } from './Balance'
import { device, permission, session } from './boot'
import { deletion, forgetWhatWasTyped } from './deletion'
import { isFilling, watchFilling } from './filling'
import { invite } from './invite'
import { Claim, ClaimAgain, Join, LinkGone, wasClaimed } from './Join'
import { Ledger } from './Ledger'
import { createLinks } from './links'
import { native } from './native'
import { Members } from './Members'
import { Message } from './Message'
import { NewTrip } from './NewTrip'
import { lookAgain, Offline } from './OfflinePages'
import { offline } from './offline'
import { createPlaces } from './places'
import { createPull } from './pull'
import { readNow } from './read-now'
import { Review } from './Review'
import { isInApp, type Page } from './routes'
import { Settings } from './Settings'
import { OPEN_WINDOW, Shell, useWindowOnTop } from './Shell'
import { SignIn } from './SignIn'
import { checkApple, finishApple } from './sign-in'
import { checkKept, pageAt, showLatest, subscribePages, forgetPages } from './stand-ins/app-update'
import { currentPath, leave, usePathname, useRouter } from './stand-ins/next-navigation'
import { createTaps } from './taps'
import { Trips } from './Trips'
import { TripSettingsPage } from './TripSettingsPage'
import { createVisits } from './visits'
import './app.css'

const atBottom = 'fixed inset-x-0 bottom-0 z-40 flex flex-col gap-2 px-4 pb-[calc(1rem+env(safe-area-inset-bottom))]'
/** Takes up room of its own below everything else in the window, so that its last button can always be seen above it.
 *  At 0 it stops above the padding of the window (app.css), which keeps it off the edge: more would lift it over that button. */
const atEndOfWindow = 'sticky bottom-0 z-10 order-last mt-auto shrink-0 pt-2'
/** What of a window scrolls: in its sheets that is the box inside */
const scrollerOf = (window: Element) => window.matches('dialog[data-own-title]') ? window.firstElementChild ?? window : window
/** Whoever was at the end, about to press the button there, still is. */
function keepEndInView(offer: HTMLElement | null) {
  const window = offer?.parentElement
  if (window && window.scrollHeight - window.clientHeight - window.scrollTop <= offer.offsetHeight * 2) window.scrollTop = window.scrollHeight
}
const noticeBox = 'mx-auto flex w-full max-w-lg flex-wrap items-center justify-end gap-1 rounded-2xl border border-edge bg-white py-2 pl-4 pr-1.5'
const noticeButton = 'min-h-11 min-w-11 shrink-0 rounded-lg px-3 text-sm font-semibold text-accent-deep'

/** A page that came while something was being filled in (visits.ts) */
const OfferBox = ({ text }: { text: string }) => (
  <div className={noticeBox}>
    <p className={`${noticeWords} text-sm font-medium text-ink`}>{text}</p>
    <button type="button" onClick={visits.accept} className={noticeButton}>打開</button>
    <button type="button" onClick={visits.dismiss} aria-label="不打開" className={noticeButton}><span aria-hidden="true">✕</span></button>
  </div>
)

/** 「已經記到了，但畫面還沒更新」 on the page; forms have their own (StaleNoteInForm). And what is offered to be opened. */
function Notice() {
  const data = useDataState()
  const saved = useSavedUnseen()
  // What was kept says itself how old it is. That something was recorded is still news there.
  const kept = useSyncExternalStore(offline.subscribe, offline.isOpen)
  const offer = useSyncExternalStore(visits.subscribe, visits.getState), onTop = useWindowOnTop()
  const offered = offer && !onTop, stale = data !== 'fresh' && (saved || !kept)
  return (
    <>
      <div data-app-update={stale || offered ? true : undefined} role="status">
        {(stale || offered) && (
          <div className={atBottom}>
            {offered && <OfferBox text={offer.text} />}
            {stale && <div className={noticeBox}><StaleText /></div>}
          </div>
        )}
      </div>
      {/* Nothing outside of a window can be pressed or is read out while it is open. */}
      {offer && onTop && createPortal(<aside ref={keepEndInView} role="alert" className={atEndOfWindow}><OfferBox text={offer.text} /></aside>, scrollerOf(onTop))}
    </>
  )
}

const places = createPlaces({ history: window.history, at: () => window.scrollY, to: y => window.scrollTo(0, y) })
// Here and not in an effect: React listens too, and by then the next page would be on the screen.
window.addEventListener('hashchange', places.moved)

/** Next to the content of a page, for as long as it is there */
function Place() {
  useLayoutEffect(() => places.shown(), [])
  return null
}

function Pages({ path }: { path: string }) {
  const page = useSyncExternalStore(subscribePages, () => pageAt(path))
  const data = useDataState()

  useEffect(() => { void pageRefresh.request(showLatest) }, [path])

  if (!page) return data === 'fresh' ? <Message>載入中…</Message> : <Offline path={path} place={<Place key={path} />} />
  return <><Place key={path} /><PageOf path={path} page={page} /></>
}

function PageOf({ path, page }: { path: string; page: Page }) {
  const router = useRouter()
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
  return page && 'ledger' in page ? page.ledger.trip.name : page ? '' : offline.title()
}
function watchTitle(changed: () => void) {
  const stops = [subscribePages(changed), offline.subscribe(changed)]
  return () => stops.forEach(stop => stop())
}

function App() {
  const { phase, user } = useSyncExternalStore(session.subscribe, session.getState)
  const path = usePathname()
  const title = useSyncExternalStore(watchTitle, () => titleOf(path))
  /** Whoever was signed in last: an ended login keeps their page and what they typed */
  const inside = phase === 'signedIn' || phase === 'expired'
  const goBack = useCallback(() => leave(path), [path])
  const invited = useSyncExternalStore(links.subscribe, links.getState)
  // After the sign-in page has left the screen
  useEffect(() => { if (phase === 'signedIn') links.entered() }, [phase, user])

  return (
    <>
      <Shell title={inside ? title : ''} back={inside && path !== '/trips' ? goBack : null} pull={phase === 'signedIn'} />
      {(phase === 'starting') && <Message>載入中…</Message>}
      {phase === 'locked' && <Message action={() => void session.start()}>現在讀不到登入資料。請先把手機解鎖，再試一次。</Message>}
      {inside && <div key={user} className="min-h-dvh"><Pages path={path} /><Notice /><RefreshOnFocus /></div>}
      {(phase === 'signedOut' || phase === 'expired') && <SignIn again={phase === 'expired'} invited={invited} />}
    </>
  )
}

class Safe extends Component<{ children: React.ReactNode }, { broken: boolean }> {
  state = { broken: false }
  static getDerivedStateFromError = () => ({ broken: true })
  /** Whoever answers when the page is pulled down is gone as well: it would never stop turning. */
  componentDidCatch() { void native.setBar({ title: 'ShareMoney', left: '', arrow: false, swipe: false, pull: false }).catch(() => {}) }
  render() {
    return this.state.broken ? <Message action={() => window.location.reload()} label="重新打開">畫面出了問題。已經送出的內容不會因此消失。</Message> : this.props.children
  }
}

const startOver = () => { window.history.replaceState('first', '', '#/trips'); places.forget() }

/** Follows the login: whose data is shown, and whose notices this phone gets. */
function followLogin() {
  let last = session.getState(), lastId: string | null = null
  session.subscribe(() => {
    const now = session.getState(), id = session.id(), before = last
    last = now
    if (now.user !== before.user || now.phase === 'signedOut') { forgetPages(); places.forget() }
    if (before.user && now.user !== before.user) linkAsked.forgetAll()
    // Deleted without an answer, and now the login is gone: asking to sign in again would make a new, empty account.
    if (now.phase === 'expired' && deletion.get() === 'sent') { forgetWhatWasTyped(); void session.signOut(); return }
    if (now.phase === 'signedIn' && (before.phase === 'signedOut' || before.phase === 'expired')) deletion.set(null)
    if (now.phase === 'signedOut' && window.location.hash) startOver()
    if (now.phase === 'signedOut' || now.phase === 'expired') { lastId = null; deletion.setTried(false); void device.stop(); return }
    if (now.phase !== 'signedIn' || !id || id === lastId) return
    lastId = id
    void checkKept()
    void finishApple()
    void checkApple()
    if (before.phase === 'expired' && before.user === now.user) void pageRefresh.request(showLatest)
    void permission.check().then(state => {
      if (session.id() !== id) return
      if (state === 'granted') void device.start(id)
      else taps.drop()
    })
  })
}

const refresh = () => void pageRefresh.request(showLatest)
/** Without a connection that is the same as 再試一次 there. */
const pulled = createPull({
  read: () => Promise.all([readNow(pageRefresh, showLatest), lookAgain(currentPath())]),
  mayPull: () => session.getState().phase === 'signedIn' && !document.querySelector(OPEN_WINDOW),
  done: () => native.pullDone().catch(() => {}),
})
const visits = createVisits({
  session,
  busy: isFilling,
  here: currentPath,
  open(path) {
    if (isInApp(path)) window.location.hash = path
    else window.open(__SITE__ + path, '_blank')
  },
  refresh,
})
const links = createLinks({ session, visits, invite, site: __SITE__, startOver })
const taps = createTaps({
  session,
  device,
  open(url) { if (url.startsWith('/') && url !== '/trips') visits.arrived(url, '有一則通知') },
  refresh,
  view: () => `${window.location.hash} ${!!document.querySelector(OPEN_WINDOW)}`,
})

/** Unlike the website's tab an app is closed all the time, by iOS too: what was sent without an answer has to survive that. */
function keepWhatWasSent() {
  Object.defineProperty(window, 'sessionStorage', { configurable: true, value: window.localStorage })
}

function Root() {
  const [ready, setReady] = useState(false)
  useEffect(() => {
    const stop = pageRefresh.watch(), ignore = watchFilling()
    const again = () => { if (document.visibilityState === 'visible') { device.retry(); void permission.again(); void session.finishLeaving(); void finishApple(); void checkApple(); void checkKept() } }
    document.addEventListener('visibilitychange', again)
    window.addEventListener('online', again)
    window.addEventListener('hashchange', visits.moved)
    const revoked = native.addListener('appleRevoked', () => void checkApple())
    const notices = native.addListener('notice', taps.arrived)
    const pulls = native.addListener('pulled', () => void pulled())
    const tapped = native.addListener('link', links.arrived)
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setReady(true)
    void session.start()
    return () => { stop(); ignore(); window.removeEventListener('hashchange', visits.moved); document.removeEventListener('visibilitychange', again); window.removeEventListener('online', again); void notices.then(n => n.remove()); void tapped.then(t => t.remove()); void pulls.then(p => p.remove()); void revoked.then(n => n.remove()) }
  }, [])
  return ready && <App />
}

keepWhatWasSent()
followLogin()
if (!window.location.hash) startOver()
createRoot(document.getElementById('app')!).render(<Safe><Root /></Safe>)
