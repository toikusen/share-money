'use client'

import { TroubleNote } from '@/components/TroubleNote'
import { useWrite } from '@/lib/use-write'
import { isTrouble, write, type Trouble } from '@/lib/write'
import { leavePush } from '@/lib/push-client'
import { REMOVE_FROM_APPLE } from '@/lib/utils/apple-left'
import { useState } from 'react'

type Reply = { success: boolean; appleLeft?: boolean } | Trouble
type Props = {
  /** In the app, which has its own notices and login to end. `evenIfAppleStays`: the person chose so. */
  send?: (evenIfAppleStays: boolean) => Promise<Reply>
  /** `appleLeft`: they have to remove the app from their Apple account themselves, and have to be told */
  onDone?: (appleLeft: boolean) => void
}

/** The notices of this browser end only once the account is gone: otherwise they would be off and the account still there. */
export async function deleteFromWebsite(evenIfAppleStays: boolean): Promise<Reply> {
  const reply = await (evenIfAppleStays ? write('deleteAccount', true) : write('deleteAccount'))
  if (!isTrouble(reply)) await leavePush(true)
  return reply
}
/** The login page says the rest: nobody is signed in any more, so this page is gone with the next refresh. */
const toSignIn = (appleLeft: boolean) => window.location.assign(appleLeft ? '/login?apple=left' : '/login')

export function DeleteAccountButton({ send = deleteFromWebsite, onDone = toSignIn }: Props) {
  const [confirming, setConfirming] = useState(false)
  const { run, busy: isPending, trouble, setTrouble } = useWrite()
  const remove = (evenIfAppleStays: boolean) => void run(() => send(evenIfAppleStays), reply => onDone(reply.appleLeft === true), false)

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
          onClick={() => remove(false)}
          className="flex-1 rounded-[10px] bg-owe px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-owe/90 disabled:opacity-50"
        >
          {isPending ? '刪除中…' : '確認永久刪除'}
        </button>
      </div>
      {trouble && 'apple' in trouble && (
        <div className="flex flex-col gap-3 border-t border-line pt-3">
          <p className="text-xs text-ink-3 leading-relaxed">
            一直解除不了的話，也可以先刪除帳號，再自己移除：{REMOVE_FROM_APPLE}
          </p>
          <button
            type="button"
            disabled={isPending}
            onClick={() => remove(true)}
            className="rounded-[10px] bg-fill px-4 py-2 text-sm font-medium text-owe transition-colors hover:bg-owe/10 disabled:opacity-50"
          >
            還是要刪除
          </button>
        </div>
      )}
    </div>
  )
}
