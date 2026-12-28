'use client'

import { MemberAvatar } from '@/components/MemberAvatar'
import { MemberSheet, primaryClass } from './MemberSheet'

type Guest = { id: string; name: string; photo?: string }

/** 「合併重複成員」 for someone who may: which 臨時成員 is it about? */
export function PickOffline({ guests, onPick, onClose }: { guests: Guest[]; onPick: (id: string) => void; onClose: () => void }) {
  return (
    <MemberSheet title="要合併哪一位臨時成員？" step="pick-offline" onClose={onClose}>
      <p className="text-ink-2 text-pretty">選已經用自己的帳號加入的那一位。下一步再選他的帳號，還不會合併。</p>
      <ul className="flex flex-col gap-1">
        {guests.map(g => (
          <li key={g.id}>
            <button type="button" onClick={() => onPick(g.id)}
              className="flex w-full min-h-14 items-center gap-3 rounded-xl px-3 py-2 text-left hover:bg-fill focus-visible:outline-2 focus-visible:outline-accent">
              <MemberAvatar id={g.id} name={g.name} photo={g.photo} guest className="text-xl @max-[15rem]:hidden" />
              <span className="min-w-0 flex-1 font-semibold wrap-anywhere">{g.name}</span>
              <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="size-4 shrink-0 text-ink-4">
                <path d="M9 18l6-6-6-6" />
              </svg>
            </button>
          </li>
        ))}
      </ul>
    </MemberSheet>
  )
}

/** Whom to ask. creatorName null = the creator deleted their account. */
export function whoCanMerge(creatorName: string | null, hasManagers: boolean): string {
  if (creatorName !== null) return `請帳本建立者（${creatorName}）或管理者處理`
  return hasManagers ? '請管理者處理' : '現在沒有人能處理，因為帳本建立者已經刪除帳號，也沒有管理者'
}

/** 「合併重複成員」 for everybody else. */
export function AskToMerge({ creatorName, managerNames, onClose }: { creatorName: string | null; managerNames: string[]; onClose: () => void }) {
  return (
    <MemberSheet title="合併重複成員" step="ask" onClose={onClose}>
      <div className="flex flex-col gap-2 text-pretty wrap-anywhere">
        <p className="text-lg font-semibold">{whoCanMerge(creatorName, managerNames.length > 0)}。</p>
        <p className="text-ink-2">合併會改到其他人的金額，所以不是每個人都能做。</p>
        {managerNames.length > 0 && <p className="text-ink-2">目前的管理者：{managerNames.join('、')}</p>}
      </div>
      <button type="button" onClick={onClose} className={primaryClass}>知道了</button>
    </MemberSheet>
  )
}
