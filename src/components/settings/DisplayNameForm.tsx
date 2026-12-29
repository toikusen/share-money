'use client'

import { useState } from 'react'
import { TroubleNote } from '@/components/TroubleNote'
import { useAttempt } from '@/lib/use-attempt'
import { useWrite } from '@/lib/use-write'
import { write } from '@/lib/write'
import { DISPLAY_NAME_MAX_LENGTH } from '@/lib/utils/profile'
import type { Versions } from '@/lib/utils/setting'

export function DisplayNameForm({ userId, initialName, versions }: { userId: string; initialName: string; versions: Versions | undefined }) {
  const { run, busy: isPending, trouble, setTrouble } = useWrite()
  const attempt = useAttempt(versions)
  const [saved, setSaved] = useState(false)

  function handleSubmit(formData: FormData) {
    setSaved(false)
    void run(() => attempt(formData.get('display_name'), stamp => write('updateDisplayName', stamp, userId, formData)), () => setSaved(true))
  }

  return (
    <form onSubmit={e => { e.preventDefault(); handleSubmit(new FormData(e.currentTarget)) }} className="flex flex-col gap-3">
      <div>
        <label htmlFor="display_name" className="sr-only">顯示名稱</label>
        <input
          id="display_name"
          name="display_name"
          type="text"
          required
          maxLength={DISPLAY_NAME_MAX_LENGTH}
          defaultValue={initialName}
          className="w-full bg-fill border-0 rounded-[10px] px-3 py-2.5 text-sm text-ink focus:outline-none focus:ring-2 focus:ring-accent/35"
        />
        <p className="text-xs text-ink-4 mt-1.5">其他成員會在帳本與分帳中看到這個名稱</p>
      </div>

      <TroubleNote trouble={trouble} onChange={setTrouble} />
      {saved && <p className="text-sm text-gain">已更新</p>}

      <button
        type="submit"
        disabled={isPending}
        className="self-start bg-accent text-white text-sm font-semibold px-4 py-2 rounded-[10px] hover:bg-accent-deep transition-colors disabled:opacity-50"
      >
        {isPending ? '儲存中…' : '儲存'}
      </button>
    </form>
  )
}
