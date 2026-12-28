'use client'

import { useEffect, useRef, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { appUpdate } from '@/lib/app-update'
import { refreshInPlace } from '@/lib/utils/refresh'
import { isTrouble, type Trouble } from '@/lib/write'

const REFRESH_WITHIN_MS = 8_000
export const NO_CONNECTION = '現在連不上，請稍後再試。'

/**
 * Shows the outcome of a write together with the new data: `apply` (closing the
 * form, say) runs in the transition of the refresh. When the data cannot be
 * loaded it runs anyway, and the page says that it may be out of date.
 */
export function useShowDone() {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [late, setLate] = useState(false)
  const loading = useRef(false)
  useEffect(() => { loading.current = isPending }, [isPending])

  async function showDone(apply: () => void) {
    let applied = false
    const once = () => { if (!applied) { applied = true; apply() } }
    setLate(false)
    await refreshInPlace(() => startTransition(() => { once(); router.refresh() }))
    if (!applied) { once(); return }
    // Still loading: the answer is known, so stop waiting for the amounts.
    setTimeout(() => { if (loading.current) { apply(); setLate(true) } }, REFRESH_WITHIN_MS)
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
    try {
      const reply = await send()
      const done = () => apply?.(reply as Exclude<Reply, Trouble>)
      if (isTrouble(reply)) setTrouble(reply)
      else if (refresh) await showDone(done)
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
