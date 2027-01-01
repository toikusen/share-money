'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { AboutMember } from '@/components/blocks/AboutMember'
import { MemberAvatar } from '@/components/MemberAvatar'
import { TroubleNote } from '@/components/TroubleNote'
import { stillHere } from '@/lib/still-here'
import { useShowDone } from '@/lib/use-write'
import { write } from '@/lib/write'
import { isFinalError, isStaleAfter, type UndoResult } from '@/lib/utils/member-merge'
import { refreshInPlace } from '@/lib/utils/refresh'
import { MemberSheet, primaryClass, quietClass, SheetAlert } from './MemberSheet'

export type Binding = {
  user_id: string
  offline_name: string
  merged: boolean
  /** Missing or false: merged before 0030, nothing was saved to undo it with */
  can_undo?: boolean
}

type Props = {
  tripId: string
  member: { id: string; name: string; hidden?: boolean; blocked?: boolean }
  binding: Binding
  self: boolean
  /** The caller is the trip creator, not a manager */
  isCreator: boolean
  /** Why a manager can't release this account; null = they can */
  blocked: string | null
  onClose: () => void
}

/** An account that took over a 臨時成員: undo the merge, or release the member. */
export function BoundMember({ tripId, member, binding, self, isCreator, blocked, onClose }: Props) {
  const router = useRouter()
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState<{ text: string; final: boolean; unsure?: boolean } | null>(null)
  const [undone, setUndone] = useState<Extract<UndoResult, { merged: true }> | null>(null)
  const [sending, setSending] = useState(false)
  const { showDone, showing } = useShowDone()
  const isPending = sending || showing
  const offlineName = binding.offline_name
  const who = self ? '你' : member.name

  async function unbind() {
    setError(null)
    setSending(true)
    const here = stillHere()
    const res = await write('unbindMember', tripId, member.id)
    if (!('result' in res)) {
      const code = 'code' in res ? res.code : null
      setError({ text: res.error, final: code !== null && isFinalError(code), unsure: 'unsure' in res ? res.unsure : code === 'UNKNOWN' })
      if (code !== null && isStaleAfter(code)) void refreshInPlace(() => router.refresh(), true)
    } else {
      const { result } = res
      // Released themselves: this trip is no longer theirs to see.
      if (!result.merged && self) {
        if (here()) router.push('/trips')
        else void refreshInPlace(() => router.refresh())
      }
      else await showDone(() => { if (result.merged) setUndone(result); else onClose() }, result.merged ? 'stay' : 'reload')
    }
    setSending(false)
  }

  if (undone) {
    return (
      <MemberSheet title="復原好了" step="undone" onClose={onClose}>
        <UndoSummary result={undone} offlineName={offlineName} who={who} />
        <button type="button" onClick={onClose} className={primaryClass}>知道了</button>
      </MemberSheet>
    )
  }

  const refused = binding.merged || isCreator ? null : blocked
  const canUndo = refused === null && (!binding.merged || binding.can_undo === true)
  const label = binding.merged ? '復原合併' : '解除綁定'
  return (
    <MemberSheet title={member.name} step={confirming ? 'confirm' : 'info'} busy={isPending} onClose={onClose}>
      <div className="flex items-center gap-3">
        <MemberAvatar id={member.id} name={member.name} self={self} className="text-2xl" />
        <p className="min-w-0 text-pretty wrap-anywhere">
          {binding.merged ? `已把「${offlineName}」的帳目合併到這個帳號。` : `這個帳號加入時接手了臨時成員「${offlineName}」的帳。`}
        </p>
      </div>
      {refused && <p className="rounded-xl bg-fill px-3.5 py-3 text-pretty">{refused}</p>}
      {!canUndo && !refused && <p className="rounded-xl bg-fill px-3.5 py-3 text-ink-2">這次綁定是合併，無法自動解除。</p>}
      {canUndo && confirming && (
        <div className="flex flex-col gap-2 text-pretty wrap-anywhere">
          {binding.merged ? (
            <>
              <p>「{offlineName}」會回到成員裡，和{who}分開算，相關的帳回到合併前的金額。{who}還是會留在帳本。</p>
              <p className="text-ink-2">合併後有人改過的帳不會動。合併後才記的帳，留給{who}。</p>
            </>
          ) : (
            <>
              <p>解除後，帳目會回到臨時成員「{offlineName}」，{self ? '你會離開這個帳本，也不再是管理者' : `${member.name} 會被移出帳本`}。{self ? '你' : '他'}建立的費用改由{isCreator ? '你' : '帳本建立者'}管理。</p>
              {isCreator && <p>和他有關、還沒確認的還款，會變成已確認。</p>}
            </>
          )}
        </div>
      )}
      {error && (error.unsure
        ? <TroubleNote trouble={{ error: error.text, unsure: true }} onChange={left => setError(left && { text: left.error, final: false, unsure: left.unsure })} />
        : <SheetAlert>{error.text}</SheetAlert>)}
      {canUndo && !error?.final && (confirming ? (
        <div className="flex flex-col gap-2">
          <button type="button" disabled={isPending} onClick={unbind} className={primaryClass}>
            {isPending ? '處理中…' : binding.merged ? `把「${offlineName}」分開` : '確定解除'}
          </button>
          <button type="button" disabled={isPending} onClick={() => { setError(null); setConfirming(false) }} className={quietClass}>先不要</button>
        </div>
      ) : (
        <button type="button" onClick={() => setConfirming(true)} className={quietClass}>{label}</button>
      ))}
      {!self && !confirming && <AboutMember tripId={tripId} member={{ ...member, display_name: member.name }} onDone={onClose} />}
    </MemberSheet>
  )
}

/** What the undo did, and what it left for a person to look at. */
export function UndoSummary({ result, offlineName, who }: { result: Extract<UndoResult, { merged: true }>; offlineName: string; who: string }) {
  const { restored, changed, deleted } = result
  return (
    <div className="flex flex-col gap-4 text-pretty wrap-anywhere">
      <p className="text-lg font-semibold">「{offlineName}」已經和{who}分開了{restored > 0 && `，${restored} 筆帳回到合併前`}。</p>
      {changed.length > 0 && (
        <div className="rounded-xl bg-fill px-3.5 py-3">
          <p>這 {changed.length} 筆合併後有人改過，所以沒有動，請看一下要不要自己改：</p>
          <ul className="mt-1 list-disc pl-6 font-semibold">
            {changed.map(c => <li key={c.expense_id}>{c.title}</li>)}
          </ul>
        </div>
      )}
      {deleted > 0 && <p className="text-ink-2">另外 {deleted} 筆已經被刪除，不會回來。</p>}
    </div>
  )
}
