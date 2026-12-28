'use client'

import { useState, useSyncExternalStore } from 'react'
import { appUpdate } from '@/lib/app-update'
import { pageRefresh } from '@/lib/utils/refresh'

export const useStale = () => useSyncExternalStore(pageRefresh.subscribe, pageRefresh.isStale, () => false)

/** 「資料可能不是最新」 and the button that tries again; it leaves once the data is fresh. */
export function StaleText() {
  const [busy, setBusy] = useState(false)

  async function retry() {
    setBusy(true)
    // Shows the offer even if it was put off: that is what the button found.
    if (await pageRefresh.retry() === 'new') appUpdate.remind()
    setBusy(false)
  }

  return (
    <>
      <p className="min-w-0 flex-1 text-sm font-medium text-ink">資料可能不是最新</p>
      <button type="button" onClick={retry} disabled={busy}
        className="min-h-11 shrink-0 rounded-lg px-3 text-sm font-semibold text-accent transition-colors hover:bg-accent/10 disabled:opacity-50">
        {busy ? '重試中…' : '再試一次'}
      </button>
    </>
  )
}

/** For forms that show amounts: they cover the note at the bottom of the page. */
export function StaleNoteInForm() {
  const stale = useStale()
  // Out of the layout while empty, but always there: screen readers only
  // announce changes inside a region they already know.
  return (
    <div role="status" className="flex items-center gap-1 rounded-xl bg-fill py-1 pl-3.5 pr-1 empty:absolute">
      {stale && <StaleText />}
    </div>
  )
}
