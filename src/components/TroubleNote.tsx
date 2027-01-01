'use client'

import { useState } from 'react'
import { useRefreshNow } from '@/lib/use-write'
import { inWords } from '@/lib/words'
import type { Trouble } from '@/lib/write'

type Props = {
  trouble: Trouble | null
  /** What 重新整理 found: null = the message is dealt with */
  onChange: (trouble: Trouble | null) => void
  /** Instead of loading the page's data again */
  refresh?: () => Promise<Trouble | null>
  /** Of the button, when it does something else than 重新整理 */
  label?: string
}

/** What went wrong with a write, and 重新整理 when nobody knows whether it did. */
export function TroubleNote({ trouble, onChange, refresh, label = '重新整理' }: Props) {
  const refreshNow = useRefreshNow()
  const [busy, setBusy] = useState(false)
  if (!trouble) return null

  async function look() {
    setBusy(true)
    const left = await (refresh ?? refreshNow)()
    setBusy(false)
    onChange(left)
  }

  return (
    <div role="alert" className="flex w-full flex-wrap items-center justify-end gap-2 rounded-xl bg-owe/5 px-3.5 py-3 text-base text-ink">
      <p className="min-w-0 grow basis-[10rem] text-pretty wrap-anywhere">{inWords(trouble.error)}</p>
      {trouble.unsure && (
        <button type="button" onClick={look} disabled={busy}
          className="min-h-11 shrink-0 rounded-lg bg-white px-3.5 font-semibold text-accent-deep transition-colors hover:bg-fill disabled:opacity-50">
          {busy ? '請稍候…' : inWords(label)}
        </button>
      )}
    </div>
  )
}
