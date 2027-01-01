'use client'

import { useEffect, useRef } from 'react'
import { inWords } from '@/lib/words'

export const primaryClass =
  'flex w-full min-h-12 items-center justify-center rounded-xl bg-accent px-4 py-3 text-lg font-semibold leading-snug text-white transition-colors hover:bg-accent-deep focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-50 wrap-anywhere'
export const quietClass =
  'flex w-full min-h-11 items-center justify-center rounded-xl px-4 py-2.5 text-[1.0625rem] font-medium text-ink-2 transition-colors hover:bg-fill focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50'

type Props = {
  title: string
  /** A new step gets the focus on its heading, so a screen reader starts there */
  step: string
  /** While something is being saved, closing would hide the result */
  busy?: boolean
  onClose: () => void
  children: React.ReactNode
}

/** Bottom sheet on a native modal dialog: focus stays inside, Esc closes. */
export function MemberSheet({ title, step, busy = false, onClose, children }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal()
  }, [])
  useEffect(() => { heading.current?.focus() }, [step])

  return (
    <dialog
      ref={dialog}
      aria-labelledby="member-sheet-title"
      data-own-title
      onCancel={e => { e.preventDefault(); if (!busy) onClose() }}
      // Pressing Esc again and again closes it whatever onCancel says. Open it
      // again while saving, so the outcome still has a place to appear.
      onClose={() => { if (busy) dialog.current?.showModal(); else onClose() }}
      onClick={e => { if (e.target === e.currentTarget && !busy) onClose() }}
      className="fixed inset-0 m-0 flex h-dvh max-h-none w-full max-w-none items-end justify-center bg-ink/40 p-0 backdrop:bg-transparent sm:items-center sm:p-4"
    >
      <div className="@container flex max-h-[94dvh] w-full max-w-md flex-col gap-5 overflow-y-auto overscroll-contain rounded-t-2xl bg-white p-5 text-left text-[1.0625rem] leading-normal text-ink sm:rounded-2xl sm:p-6">
        <div className="flex items-start justify-between gap-3">
          <h2 id="member-sheet-title" ref={heading} tabIndex={-1} className="min-w-0 text-[1.35rem] font-bold leading-snug outline-none wrap-anywhere">{title}</h2>
          <button type="button" onClick={onClose} disabled={busy}
            className="-my-1.5 -mr-2 min-h-11 shrink-0 rounded-lg px-2 text-base text-ink-2 hover:bg-fill focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50">
            關閉
          </button>
        </div>
        {children}
      </div>
    </dialog>
  )
}

/** Something the user has to read before going on. */
export function SheetAlert({ children }: { children: React.ReactNode }) {
  return <p role="alert" className="rounded-xl bg-owe/5 px-3.5 py-3 text-ink text-pretty">{typeof children === 'string' ? inWords(children) : children}</p>
}

const MONEY = /(（?(?:NT\$|HK\$|CN¥|[¥₩₫$€฿£])[\d,.]+)/

/** Text whose amounts move to the next line whole, and break only when one alone is too wide. */
export function MoneyText({ children }: { children: string }) {
  return children.split(MONEY).map((part, i) => i % 2 === 1
    ? <span key={i} className="inline-block max-w-full wrap-anywhere">{part}</span>
    : part)
}
