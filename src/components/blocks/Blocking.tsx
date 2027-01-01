'use client'

import { useState } from 'react'
import { TroubleNote } from '@/components/TroubleNote'
import { REPORTS_WITHIN } from '@/lib/site'
import { useWrite } from '@/lib/use-write'
import { formatExpenseDate } from '@/lib/utils/datetime'
import type { HiddenByMe } from '@/lib/utils/hide'
import type { ReportKind } from '@/lib/utils/reports'
import { write } from '@/lib/write'

const buttonClass = 'min-h-11 rounded-xl px-3 text-base font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50'

/** 「看原文」 of one thing that is hidden. `about`: what it is, for screen readers. */
export function OriginalText({ kind, tripId, targetId, about }: { kind: ReportKind; tripId: string | null; targetId: string; about: string }) {
  const [lines, setLines] = useState<{ label: string; text: string }[] | null>(null)
  const { run, busy, trouble, setTrouble } = useWrite()
  if (lines) return (
    <div className="flex flex-col gap-2 rounded-xl bg-fill p-3.5 text-base">
      <dl role="status" className="flex flex-col gap-1.5">
        {lines.map(({ label, text }) => <div key={label}><dt className="text-ink-2">{label}</dt><dd className="whitespace-pre-wrap text-ink wrap-anywhere">{text}</dd></div>)}
      </dl>
      <button type="button" onClick={() => setLines(null)} className={`${buttonClass} self-start text-ink-2`}>收起來</button>
    </div>
  )
  return (
    <div className="flex flex-col gap-2">
      <button type="button" disabled={busy} aria-label={`看原文：${about}`} className={`${buttonClass} self-start text-accent-deep hover:bg-fill`}
        onClick={() => void run(() => write('originalText', kind, tripId, targetId), reply => setLines(reply.lines), false)}>
        {busy ? '讀取中…' : '看原文'}
      </button>
      <TroubleNote trouble={trouble} onChange={setTrouble} />
    </div>
  )
}

const AFTER_BLOCKING = [
  '名字、照片，和對方寫的費用名稱、備註會對你收起來，可以逐筆按「看原文」。',
  '金額不會變。對方記的帳和等你確認的還款，照樣會算。',
  '你建立的帳本，對方不能再加入；已經在裡面的會留著。',
  '之後你收到的通知，都不會顯示名字和內容。',
  `會同時送出一筆檢舉，我們會在${REPORTS_WITHIN}處理。不會告訴對方。`,
]

/** Says first what it does. `onDone`: it is done, and the page behind is being read again. */
export function BlockButton({ tripId, userId, onDone }: { tripId: string; userId: string; onDone: () => void }) {
  // The same number for as long as this is open: pressed again, it is the same report
  const [requestId, setRequestId] = useState<string | null>(null)
  const { run, busy, trouble, setTrouble } = useWrite()
  if (!requestId) return <button type="button" onClick={() => { setTrouble(null); setRequestId(crypto.randomUUID()) }} className={`${buttonClass} w-full text-owe hover:bg-owe/5`}>封鎖這位成員</button>
  return (
    <div role="group" aria-label="封鎖這位成員" className="flex flex-col gap-3 rounded-xl bg-fill p-3.5">
      <BlockingExplained />
      <TroubleNote trouble={trouble && (trouble.unsure ? { error: '不確定有沒有封鎖。可以再按一次，不會重複。' } : trouble)} onChange={setTrouble} />
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={busy} onClick={() => setRequestId(null)} className={`${buttonClass} flex-1 bg-white text-ink-2`}>取消</button>
        <button type="button" autoFocus disabled={busy} className={`${buttonClass} flex-1 bg-white text-owe`}
          onClick={() => void run(() => write('blockMember', requestId, tripId, userId), onDone)}>{busy ? '封鎖中…' : '確定封鎖'}</button>
      </div>
    </div>
  )
}

export function BlockingExplained() {
  return (
    <div className="text-base text-ink text-pretty">
      <p>封鎖後：</p>
      <ul className="list-disc pl-5">{AFTER_BLOCKING.map(text => <li key={text}>{text}</li>)}</ul>
      <p className="mt-1">可以到「設定」的「已封鎖的人」解除。</p>
    </div>
  )
}

/** `reported`: this person was only reported, so it is about the name alone and never unblocks anybody. */
export function UnblockButton({ userId, about, reported = false, onDone }: { userId: string; about: string; reported?: boolean; onDone?: () => void }) {
  const { run, busy, trouble, setTrouble } = useWrite()
  const label = reported ? '不再收起' : '解除封鎖'
  return (
    <div className="flex flex-col gap-2">
      <button type="button" disabled={busy} aria-label={`${label}：${about}`} className={`${buttonClass} self-start text-accent-deep hover:bg-fill`}
        onClick={() => void run(() => write(reported ? 'showMember' : 'unblockMember', userId), () => onDone?.())}>{busy ? '處理中…' : label}</button>
      <TroubleNote trouble={trouble} onChange={setTrouble} />
    </div>
  )
}

/** In the settings: whom I blocked, and below it what I reported. null = could not be read, which is not the same as nothing. */
export function HiddenThings({ hiding }: { hiding: HiddenByMe | null }) {
  if (!hiding) return <p className="text-base text-ink-2">現在讀不到已封鎖的人和檢舉後收起的內容，請稍後再看。</p>
  return <>
    <BlockedPeople people={hiding.people} />
    {hiding.reported > 0 && <ShowReported count={hiding.reported} />}
  </>
}

const AFTER_SHOWING = [
  '檢舉過的名字和內容會照原文顯示，已經刪除的也算在這幾筆裡。',
  '檢舉紀錄會留著，我們照樣處理。',
  '已封鎖的人不受影響，照樣收起。',
  '沒有封鎖任何人的話，之後的通知會恢復顯示名字和內容。',
]

/** Says first what it does. Gone once it is done: then there is nothing left to show. */
function ShowReported({ count }: { count: number }) {
  const [asking, setAsking] = useState(false)
  const { run, busy, trouble, setTrouble } = useWrite()
  return (
    <div className="mt-4 flex flex-col gap-2 border-t border-edge pt-4">
      <p className="text-base text-ink text-pretty">檢舉後收起了 {count} 筆。{!asking && '還有收起的內容時，通知不會顯示名字和內容。'}</p>
      {!asking ? <button type="button" onClick={() => { setTrouble(null); setAsking(true) }} className={`${buttonClass} -ml-3 self-start text-accent-deep hover:bg-fill`}>全部不再收起</button> : (
        <div role="group" aria-label="全部不再收起" className="flex flex-col gap-3 rounded-xl bg-fill p-3.5">
          <ShowingExplained />
          <TroubleNote trouble={trouble} onChange={setTrouble} />
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={busy} onClick={() => setAsking(false)} className={`${buttonClass} flex-1 bg-white text-ink-2`}>取消</button>
            <button type="button" autoFocus disabled={busy} className={`${buttonClass} flex-1 bg-white text-accent-deep`}
              onClick={() => void run(() => write('showReported'), () => setAsking(false))}>{busy ? '處理中…' : '確定不再收起'}</button>
          </div>
        </div>
      )}
    </div>
  )
}

export const ShowingExplained = () => <ul className="list-disc pl-5 text-base text-ink text-pretty">{AFTER_SHOWING.map(text => <li key={text}>{text}</li>)}</ul>

/** Never the real names, only on request. */
function BlockedPeople({ people }: { people: HiddenByMe['people'] }) {
  if (people.length === 0) return <p className="text-base text-ink-2">沒有封鎖任何人。</p>
  return (
    <ul className="flex flex-col gap-4">
      {people.map(({ id, since }) => {
        const name = `已封鎖的成員 ${id.slice(0, 4)}`
        return (
          <li key={id}>
            <p className="text-base font-semibold text-ink">{name}</p>
            <p className="text-base text-ink-2">{formatExpenseDate(since)}封鎖</p>
            <div className="-ml-3 flex flex-wrap gap-x-2">
              <OriginalText kind="member" tripId={null} targetId={id} about={name} />
              <UnblockButton userId={id} about={name} />
            </div>
          </li>
        )
      })}
    </ul>
  )
}

/** Before joining. Does not say who. */
export const BlockedInside = () => (
  <p role="note" className="w-full rounded-xl bg-fill px-3.5 py-3 text-left text-base text-ink text-pretty">這本帳本裡有你封鎖的人。加入後你們會在同一本帳，對方看得到你的名字和你記的帳，對方記的帳也會照樣算。</p>
)
