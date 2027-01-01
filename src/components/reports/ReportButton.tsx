'use client'

import { useState } from 'react'
import { TroubleNote } from '@/components/TroubleNote'
import { REPORTS_WITHIN } from '@/lib/site'
import { useWrite } from '@/lib/use-write'
import type { ReportKind } from '@/lib/utils/reports'
import { write } from '@/lib/write'

type Props = {
  kind: ReportKind
  tripId: string
  targetId: string
  /** What is reported, for the button: 「檢舉這筆費用」 */
  label: string
  /** Only 「檢舉」 is shown; `label` is for screen readers */
  short?: boolean
  /** It was sent, and the page is being read again */
  onSent?: () => void
}

const buttonClass = 'min-h-11 rounded-xl px-3 text-base font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50'

/**
 * Asks once more in place, so it also works inside a dialog. What is reported is hidden
 * from who reports it (0040), so the page behind is read again once it is sent.
 */
export function ReportButton({ kind, tripId, targetId, label, short = false, onSent }: Props) {
  const [step, setStep] = useState<'closed' | 'asking' | 'sent'>('closed')
  // The same number for as long as this is open: pressed again, it is the same report
  const [requestId, setRequestId] = useState('')
  const { run, busy, trouble, setTrouble } = useWrite()

  function ask() {
    setRequestId(crypto.randomUUID())
    setTrouble(null)
    setStep('asking')
  }

  if (step === 'sent') return <p role="status" className="py-2 text-base text-ink-2 text-pretty">已收到檢舉，也對你收起來了。我們會在{REPORTS_WITHIN}處理。</p>
  if (step === 'closed') return (
    <button type="button" onClick={ask} aria-label={short ? label : undefined} className={`${buttonClass} ${short ? 'min-w-11 font-normal' : 'w-full'} text-ink-2 hover:bg-fill`}>
      {short ? '檢舉' : label}
    </button>
  )
  return (
    <div role="group" aria-label={label} className="flex flex-col gap-3 rounded-xl bg-fill p-3.5">
      <p className="text-base text-ink text-pretty">要檢舉不適當的內容嗎？我們會留下現在的文字，在{REPORTS_WITHIN}處理。不會告訴對方是誰檢舉的。</p>
      <p className="text-base text-ink text-pretty">送出後，這項會對你收起來，金額不變。之後你收到的通知，都不會顯示名字和內容。可以到「設定」的「已封鎖的人」下面改回來。</p>
      <TroubleNote trouble={trouble && (trouble.unsure ? { error: '不確定有沒有送到。可以再按一次，不會重複檢舉。' } : trouble)} onChange={setTrouble} />
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={busy} onClick={() => setStep('closed')} className={`${buttonClass} flex-1 bg-white text-ink-2`}>取消</button>
        <button type="button" autoFocus disabled={busy} className={`${buttonClass} flex-1 bg-white text-owe`}
          onClick={() => void run(() => write('sendReport', requestId, kind, tripId, targetId), () => { setStep('sent'); onSent?.() })}>
          {busy ? '送出中…' : '送出檢舉'}
        </button>
      </div>
    </div>
  )
}
