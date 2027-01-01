'use client'

import { TroubleNote } from '@/components/TroubleNote'
import { useWrite } from '@/lib/use-write'
import { write, type Trouble } from '@/lib/write'
import { leavePush } from '@/lib/push-client'
import { useState } from 'react'

type Props = {
  /** In the app, which has its own notices and login to end */
  send?: () => Promise<{ success: boolean } | Trouble>
  onDone?: () => void
}

async function sendFromWebsite() {
  await leavePush()
  return write('deleteAccount')
}
const toSignIn = () => window.location.assign('/login')

export function DeleteAccountButton({ send = sendFromWebsite, onDone = toSignIn }: Props) {
  const [confirming, setConfirming] = useState(false)
  const { run, busy: isPending, trouble, setTrouble } = useWrite()

  if (!confirming) {
    return (
      <button
        type="button"
        onClick={() => setConfirming(true)}
        className="w-full flex items-center justify-center rounded-[10px] bg-fill px-4 py-2 text-sm font-medium text-owe transition-colors hover:bg-owe/10"
      >
        刪除帳號
      </button>
    )
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-ink-3 leading-relaxed">
        帳號與登入資訊將永久刪除，無法復原。你在各帳本中的費用紀錄會保留給其他成員結算，名稱顯示為「已刪除使用者」。
      </p>
      <TroubleNote trouble={trouble} onChange={setTrouble} />
      <div className="flex gap-2">
        <button
          type="button"
          disabled={isPending}
          onClick={() => setConfirming(false)}
          className="flex-1 rounded-[10px] bg-fill px-4 py-2 text-sm font-medium text-ink-2 transition-colors hover:bg-fill/70 disabled:opacity-50"
        >
          取消
        </button>
        <button
          type="button"
          disabled={isPending}
          onClick={() => void run(send, onDone, false)}
          className="flex-1 rounded-[10px] bg-owe px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-owe/90 disabled:opacity-50"
        >
          {isPending ? '刪除中…' : '確認永久刪除'}
        </button>
      </div>
    </div>
  )
}
