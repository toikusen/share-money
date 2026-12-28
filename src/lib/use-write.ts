'use client'

import { useEffect, useRef, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { appUpdate } from '@/lib/app-update'
import { hasUnsent, sendingForm } from '@/lib/unsent'
import { rememberSaved } from '@/lib/saved-notice'
import { pageRefresh, refreshInPlace } from '@/lib/utils/refresh'
import { isTrouble, mayInterrupt, type Trouble } from '@/lib/write'

const REFRESH_WITHIN_MS = 8_000
export const NO_CONNECTION = '現在連不上，請稍後再試。'

/** Two answers may arrive together; the page is loaded again once. */
let reloading = false

/**
 * `reload`: the page may be loaded again to show what was saved. `stay`: not
 * here, `apply` shows something that would be lost. `notSaved`: the same, and
 * what was sent now was not saved, only something sent before.
 */
type Outcome = 'reload' | 'stay' | 'notSaved'

/**
 * Shows the outcome of a write together with the new data: `apply` (closing the
 * form, say) runs in the transition of the refresh. When the data cannot be
 * loaded it runs anyway, and the page says that it was saved.
 *
 * `apply` belongs to this component: once it is gone (the user closed the form
 * while waiting) nothing is applied any more, whatever is open by then.
 */
export function useShowDone() {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [late, setLate] = useState(false)
  const loading = useRef(false)
  const gone = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => { loading.current = isPending }, [isPending])
  useEffect(() => {
    gone.current = false
    return () => { gone.current = true; clearTimeout(timer.current) }
  }, [])

  async function showDone(apply: () => void, outcome: Outcome = 'reload') {
    let applied = false
    const once = () => { if (!applied && !gone.current) { applied = true; apply() } }
    clearTimeout(timer.current)
    setLate(false)
    let refreshed = false
    const refresh = () => {
      refreshed = true
      startTransition(() => { once(); router.refresh() })
    }
    const version = await (outcome === 'notSaved' ? pageRefresh.changedBefore(refresh) : pageRefresh.saved(refresh))
    if (!refreshed) once()
    if (version === 'new') {
      // Only the whole page can show what was saved. The notice says so instead
      // when that would lose something; with other writes on their way the last
      // one to succeed does it.
      if (outcome === 'reload' && !reloading && !mayInterrupt() && !hasUnsent()) {
        reloading = true
        rememberSaved()
        window.location.reload()
      }
      return
    }
    // Still loading: the answer is known, so stop waiting for the amounts.
    if (refreshed && !gone.current) {
      timer.current = setTimeout(() => { if (loading.current) { apply(); setLate(true) } }, REFRESH_WITHIN_MS)
    }
  }
  return { showDone, showing: isPending && !late }
}

/** One write at a time, from the press to the answer on screen. */
export function useWrite() {
  const { showDone, showing } = useShowDone()
  const sending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [trouble, setTrouble] = useState<Trouble | null>(null)

  async function run<Reply extends object>(send: () => Promise<Reply>, apply?: (reply: Exclude<Reply, Trouble>) => void, refresh = true) {
    if (sending.current) return
    sending.current = true
    setBusy(true)
    setTrouble(null)
    const notSent = sendingForm()
    try {
      const reply = await send()
      if (isTrouble(reply)) notSent()
      const done = () => apply?.(reply as Exclude<Reply, Trouble>)
      if (isTrouble(reply)) {
        setTrouble(reply)
        // Refused because of something newer: that belongs on the page behind the message.
        if ('changed' in reply) await showDone(() => {}, 'notSaved')
      } else if (refresh) await showDone(done)
      else done()
    } finally {
      sending.current = false
      setBusy(false)
    }
  }
  return { run, busy: busy || showing, trouble, setTrouble }
}

/** 「重新整理」 after an unknown outcome. Resolves to what still stands in the way, or null. */
export function useRefreshNow() {
  const router = useRouter()
  return async (): Promise<Trouble | null> => {
    const version = await appUpdate.check()
    if (version === 'new') { window.location.reload(); return null }
    let refreshed = false
    if (version === 'same') await refreshInPlace(() => { refreshed = true; router.refresh() }, true)
    return refreshed ? null : { error: NO_CONNECTION, unsure: true }
  }
}
