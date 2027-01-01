'use client'

import { useRouter } from 'next/navigation'
import { TroubleNote } from '@/components/TroubleNote'
import { stillHere } from '@/lib/still-here'
import { useWrite } from '@/lib/use-write'
import { refreshInPlace } from '@/lib/utils/refresh'
import { write } from '@/lib/write'

export function DeleteTripButton({ tripId, label = '刪除' }: { tripId: string; label?: string }) {
  const router = useRouter()
  const { run, busy, trouble, setTrouble } = useWrite()

  function remove() {
    if (!confirm('確定要刪除這個帳本嗎？所有費用與分帳資料都會一併刪除。')) return
    const here = stillHere()
    void run(() => write('deleteTrip', tripId), () => {
      if (here()) router.push('/trips')
      else void refreshInPlace(() => router.refresh())
    }, false)
  }

  return (
    <div className="flex flex-col gap-2">
      <TroubleNote trouble={trouble} onChange={setTrouble} />
      <button type="button" onClick={remove} disabled={busy} className="min-h-11 w-full rounded-xl px-3 text-base font-semibold text-owe transition-colors hover:bg-owe/5 disabled:opacity-50">
        {busy ? '刪除中…' : label}
      </button>
    </div>
  )
}
