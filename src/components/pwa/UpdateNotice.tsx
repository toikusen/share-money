'use client'

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { usePathname } from 'next/navigation'
import { X } from 'lucide-react'
import { APP_VERSION, appUpdate } from '@/lib/app-update'
import { pageRefresh } from '@/lib/utils/refresh'
import { takeSaved } from '@/lib/saved-notice'
import { watchUnsent } from '@/lib/unsent'
import { noticeWords, SAVED, SAVED_NOT_SHOWN, StaleText, useDataState, useSavedUnseen } from './StaleNote'

const SAY_SAVED_FOR_MS = 10_000
const CHECK_WHILE_OPEN_MS = 30 * 60_000

/** Keeps the space in front of the notice as high as the notice, which grows with the text size. */
function makeRoom(notice: HTMLDivElement | null) {
  const space = notice?.previousElementSibling
  if (!notice || !(space instanceof HTMLElement)) return
  const observer = new ResizeObserver(() => { space.style.height = `${notice.offsetHeight}px` })
  observer.observe(notice)
  return () => observer.disconnect()
}

/**
 * Offers the new version once one is deployed. An installed iOS app keeps its
 * page in memory for days, so it looks whenever the app comes back, reconnects
 * or stays open for long. Only the button reloads, and it stays out of the way
 * while something is half filled in: here for fields on the page itself, in
 * globals.css for dialogs.
 *
 * The same place says when the data may be out of date. The offer goes first.
 */
export function UpdateNotice() {
  const available = useSyncExternalStore(appUpdate.subscribe, appUpdate.isOffered, () => false)
  const pathname = usePathname()
  /** Fields changed since the last submit */
  const edited = useRef(new Set<Element>())
  const [editingOn, setEditingOn] = useState<string | null>(null)
  const editing = editingOn === pathname
  const offered = available && !editing
  const data = useDataState()
  // Without the offer, old amounts still need a word: 更新 only where it cannot
  // throw input away.
  // First of all that something was saved: whoever does not see it records it again.
  const saved = useSavedUnseen()
  const [savedBefore, setSavedBefore] = useState(false)
  const outdatedAfterSaving = saved && data === 'outdated'
  const text = outdatedAfterSaving ? (editing ? `${SAVED}。有新版本，填完後請更新` : `${SAVED}，請更新`)
    : saved && data === 'stale' ? SAVED_NOT_SHOWN
    : savedBefore ? SAVED
    : offered ? '有新版本'
    : data === 'stale' ? '資料可能不是最新'
    : data === 'outdated' ? (editing ? '有新版本，資料可能不是最新，填完再更新' : '有新版本，資料可能不是最新')
    : null
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => pageRefresh.watch(), [])
  useEffect(() => watchUnsent(), [])
  useEffect(() => {
    if (!takeSaved()) return
    // After the first render, like everything that only this browser knows
    const show = setTimeout(() => setSavedBefore(true))
    const hide = setTimeout(() => setSavedBefore(false), SAY_SAVED_FOR_MS)
    return () => { clearTimeout(show); clearTimeout(hide) }
  }, [])
  // Going to another page worked, so an owed refresh may work now too.
  useEffect(() => { void pageRefresh.retry() }, [pathname])

  useEffect(() => {
    if (APP_VERSION === null) return

    const look = () => {
      if (document.visibilityState !== 'visible') return
      appUpdate.checkIfDue()
      void pageRefresh.retry()
    }
    const comeBack = () => {
      if (document.visibilityState !== 'visible') return
      setFailed(false)
      // Sent, or left behind on another page: nothing to lose any more.
      if (![...edited.current].some(field => field.isConnected)) setEditingOn(null)
      appUpdate.remind()
      appUpdate.checkIfDue()
    }
    const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) comeBack() }

    const onInput = ({ target }: Event) => {
      if (!(target instanceof Element) || target.closest('[role="dialog"], dialog, [type="file"]')) return
      edited.current.add(target)
      setEditingOn(window.location.pathname)
    }
    const onSubmit = () => edited.current.clear()

    // In the middle of a deploy 更新 can still bring the old page. Look once
    // more after a reload, so that it says so instead of seeming up to date.
    const [navigation] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[]
    if (navigation?.type === 'reload') void appUpdate.check()

    const timer = window.setInterval(look, CHECK_WHILE_OPEN_MS)
    document.addEventListener('visibilitychange', comeBack)
    document.addEventListener('input', onInput)
    document.addEventListener('submit', onSubmit)
    window.addEventListener('pageshow', onPageShow)
    window.addEventListener('focus', look)
    window.addEventListener('online', look)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', comeBack)
      document.removeEventListener('input', onInput)
      document.removeEventListener('submit', onSubmit)
      window.removeEventListener('pageshow', onPageShow)
      window.removeEventListener('focus', look)
      window.removeEventListener('online', look)
    }
  }, [])

  async function update() {
    setBusy(true)
    setFailed(false)
    // Reloading without a connection would swap the page for the offline one.
    const result = await appUpdate.check()
    if (result === 'new') { window.location.reload(); return }
    setBusy(false)
    setFailed(result === 'unknown')
    // Rolled back to this version: the page can catch up by itself again.
    void pageRefresh.retry()
  }

  return (
    <div data-app-update={text !== null || undefined}>
      <p role="status" className="sr-only">{text}</p>
      {text && (
        <>
          {/* Room to scroll the end of the page clear of the notice */}
          <div aria-hidden="true" />
          <div ref={makeRoom} className="pointer-events-none fixed inset-x-0 bottom-0 z-40 px-4 pb-[calc(1rem+env(safe-area-inset-bottom))]">
            <section aria-label={offered ? '版本更新' : '資料狀態'} className="anim-rise pointer-events-auto mx-auto flex max-w-lg flex-wrap items-center justify-end gap-1 rounded-2xl bg-white min-h-16 py-2.5 pl-4 pr-1.5 shadow-card-hover">
              {data === 'stale' && (saved || !offered) ? <StaleText /> : (
                <>
                  <div className={noticeWords}>
                    <p className="text-sm font-medium text-ink text-pretty">{text}</p>
                    {failed && <p role="alert" className="mt-0.5 text-xs text-ink-4">現在連不上，請稍後再試</p>}
                  </div>
                  {!editing && text !== SAVED && (
                    <button type="button" onClick={update} disabled={busy}
                      className="min-h-11 shrink-0 rounded-lg bg-accent px-3.5 text-sm font-semibold text-white transition-colors hover:bg-accent-deep disabled:opacity-50">
                      {busy ? '更新中…' : '更新'}
                    </button>
                  )}
                  {offered && !outdatedAfterSaving && text !== SAVED && (
                    <button type="button" onClick={appUpdate.dismiss} aria-label="先不更新"
                      className="flex size-11 shrink-0 items-center justify-center rounded-lg text-ink-4 transition-colors hover:bg-fill">
                      <X size={18} aria-hidden="true" />
                    </button>
                  )}
                </>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  )
}
