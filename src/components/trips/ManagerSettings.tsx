'use client'

import { useRef, useState } from 'react'
import { MemberAvatar } from '@/components/MemberAvatar'
import { TroubleNote } from '@/components/TroubleNote'
import { newAttempt, type Attempt } from '@/lib/use-attempt'
import { useWrite } from '@/lib/use-write'
import { write } from '@/lib/write'
import type { Versions } from '@/lib/utils/setting'
import { MemberSheet, primaryClass } from './MemberSheet'

type Props = {
  tripId: string
  /** Everyone who can be a manager: has an account, is not the creator */
  members: { id: string; name: string; photo?: string; manager: boolean; versions?: Versions }[]
  onClose: () => void
}

/** Trip creator only: who may help with the 臨時成員. */
export function ManagerSettings({ tripId, members, onClose }: Props) {
  const [saving, setSaving] = useState<string | null>(null)
  const { run, busy: isPending, trouble, setTrouble } = useWrite()

  /** One for each switch as it was shown: pressing it again after a lost reply is the same request */
  const attempts = useRef(new Map<string, Attempt>())

  function toggle({ id, versions }: Props['members'][number], manager: boolean) {
    setSaving(id)
    const shown = `${id} ${versions?.manager}`
    const attempt = attempts.current.get(shown) ?? newAttempt(versions)
    attempts.current.set(shown, attempt)
    // The switch moves with the refreshed page.
    void run(() => attempt(manager, stamp => write('setTripManager', stamp, tripId, id, manager)))
  }

  return (
    <MemberSheet title="設定管理者" step="managers" busy={isPending} onClose={onClose}>
      <p className="text-ink-2 text-pretty">管理者可以合併臨時成員、解除綁定、產生專屬連結、換臨時成員的照片。不能刪除帳本、不能改別人記的帳，也不能設定管理者。</p>
      {members.length === 0 ? (
        <p className="rounded-xl bg-fill px-3.5 py-3 text-pretty">還沒有可以設定的人。用自己的帳號加入帳本的成員，才能當管理者。</p>
      ) : (
        <ul className="flex flex-col gap-1">
          {members.map(m => (
            <li key={m.id}>
              <label className="flex min-h-14 cursor-pointer items-center gap-3 rounded-xl px-3 py-2 hover:bg-fill has-focus-visible:outline-2 has-focus-visible:outline-accent">
                <MemberAvatar id={m.id} name={m.name} photo={m.photo} className="text-xl @max-[15rem]:hidden" />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="font-semibold wrap-anywhere">{m.name}</span>
                  <span className="text-base text-ink-2">{isPending && saving === m.id ? '儲存中…' : m.manager ? '管理者' : '一般成員'}</span>
                </span>
                <input type="checkbox" role="switch" checked={m.manager} disabled={isPending}
                  onChange={e => toggle(m, e.target.checked)} className="size-6 shrink-0 accent-accent outline-none" />
              </label>
            </li>
          ))}
        </ul>
      )}
      <TroubleNote trouble={trouble} onChange={setTrouble} />
      <button type="button" disabled={isPending} onClick={onClose} className={primaryClass}>完成</button>
    </MemberSheet>
  )
}
