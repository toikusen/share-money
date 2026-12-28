'use client'

import { useState } from 'react'
import { createExpenseAction } from '@/lib/actions/expenses'
import { ExpenseForm } from './ExpenseForm'
import type { Profile, Currency } from '@/types/database'

type Props = {
  tripId: string
  members: Profile[]
  currentUserId: string
  foreignCurrency: Currency | null
}

/**
 * 「記一筆」, always at the bottom of the screen. `data-dock` sets
 * --dock-height in globals.css, which the page's padding and the notices that
 * share the bottom of the screen use to stay clear of it.
 */
export function AddExpenseModal({ tripId, members, currentUserId, foreignCurrency }: Props) {
  const [open, setOpen] = useState(false)

  return (
    <>
      <div data-dock className="fixed inset-x-0 bottom-0 z-30 h-(--dock-height) border-t border-edge bg-white px-5 pt-[9px]">
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="mx-auto flex h-[calc(1.75rem+24px)] w-full max-w-[29.5rem] items-center justify-center gap-2 whitespace-nowrap rounded-[10px] bg-accent text-lg font-semibold text-white transition-colors hover:bg-accent-deep focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden="true" className="size-[1em]">
            <path d="M12 5v14M5 12h14" />
          </svg>
          記一筆
        </button>
      </div>
      {open && (
        <ExpenseForm
          heading="記一筆"
          submitLabel="新增費用"
          pendingLabel="新增中..."
          members={members}
          currentUserId={currentUserId}
          foreignCurrency={foreignCurrency}
          onSubmit={values => createExpenseAction({ tripId, ...values })}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}
