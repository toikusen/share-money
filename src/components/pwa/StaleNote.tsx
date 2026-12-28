'use client'

import { useState, useSyncExternalStore } from 'react'
import { appUpdate } from '@/lib/app-update'
import { pageRefresh, type DataState } from '@/lib/utils/refresh'

export const useDataState = () => useSyncExternalStore<DataState>(pageRefresh.subscribe, pageRefresh.getState, () => 'fresh')

/** Something saved here is not on the page yet: without a word people would record it again. */
export const useSavedUnseen = () => useSyncExternalStore(pageRefresh.subscribe, pageRefresh.isSavedUnseen, () => false)
export const SAVED = '剛剛的變更已經記到了'
export const SAVED_NOT_SHOWN = `${SAVED}，但畫面還沒更新`

/** In a wrapping row: with large text the buttons go below instead of squeezing the words */
export const noticeWords = 'min-w-0 grow basis-[8rem]'

/** 「資料可能不是最新」 and the button that tries again; it leaves once the data is fresh. */
export function StaleText() {
  const saved = useSavedUnseen()
  const [busy, setBusy] = useState(false)

  async function retry() {
    setBusy(true)
    // Shows the offer even if it was put off: that is what the button found.
    if (await pageRefresh.retry() === 'new') appUpdate.remind()
    setBusy(false)
  }

  return (
    <>
      <p className={`${noticeWords} text-sm font-medium text-ink`}>{saved ? SAVED_NOT_SHOWN : '資料可能不是最新'}</p>
      <button type="button" onClick={retry} disabled={busy}
        className="min-h-11 shrink-0 rounded-lg px-3 text-sm font-semibold text-accent transition-colors hover:bg-accent/10 disabled:opacity-50">
        {busy ? '重試中…' : '再試一次'}
      </button>
    </>
  )
}

/** For forms that show amounts: they cover the note at the bottom of the page. */
export function StaleNoteInForm() {
  const data = useDataState()
  const saved = useSavedUnseen()
  // Out of the layout while empty, but always there: screen readers only
  // announce changes inside a region they already know.
  return (
    <div role="status" className="flex flex-wrap items-center justify-end gap-1 rounded-xl bg-fill py-1 pl-3.5 pr-1 empty:sr-only">
      {data === 'stale' && <StaleText />}
      {data === 'outdated' && <p className="w-full py-2.5 pr-2.5 text-sm font-medium text-ink text-pretty">{saved ? `${SAVED}，但金額不是最新，關閉後請更新` : '有新版本，金額可能不是最新，關閉後按更新'}</p>}
    </div>
  )
}
