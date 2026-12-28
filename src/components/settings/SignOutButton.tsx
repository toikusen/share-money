'use client'

import { TroubleNote } from '@/components/TroubleNote'
import { useWrite } from '@/lib/use-write'
import { write } from '@/lib/write'
import { disablePush } from '@/lib/push-client'

export function SignOutButton() {
  const { run, busy: isPending, trouble, setTrouble } = useWrite()

  return (
    <>
    <TroubleNote trouble={trouble} onChange={setTrouble} />
    <button
      type="button"
      disabled={isPending}
      onClick={() => void run(async () => {
        await disablePush().catch(() => {})
        return write('signOut')
      }, () => window.location.assign('/login'), false)}
      className="w-full flex items-center justify-center gap-2 rounded-[10px] bg-fill px-4 py-2 text-sm font-medium text-ink-2 transition-colors hover:bg-owe/10 hover:text-owe disabled:opacity-50"
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
        <polyline points="16 17 21 12 16 7" />
        <line x1="21" y1="12" x2="9" y2="12" />
      </svg>
      {isPending ? '登出中…' : '登出'}
    </button>
    </>
  )
}
