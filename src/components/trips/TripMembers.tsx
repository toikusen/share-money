'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { TroubleNote } from '@/components/TroubleNote'
import { linkAsked } from '@/lib/link-asked'
import { newAttempt } from '@/lib/use-attempt'
import { useWrite } from '@/lib/use-write'
import { isTrouble, write } from '@/lib/write'
import { MemberAvatar } from '@/components/MemberAvatar'
import { AvatarEditor } from '@/components/avatar/AvatarEditor'
import { AboutMember, HiddenName } from '@/components/blocks/AboutMember'
import { ReportButton } from '@/components/reports/ReportButton'
import { BoundMember, type Binding } from './BoundMember'
import { ManagerSettings } from './ManagerSettings'
import { MergeMember, type MergeCandidate } from './MergeMember'
import { MemberSheet } from './MemberSheet'
import { AskToMerge, PickOffline, whoCanMerge } from './MergeStart'
import { HIDDEN_NAME, nameToEdit } from '@/lib/utils/hide'
import { releaseBlock } from '@/lib/utils/member-merge'
import { UNSURE } from '@/lib/utils/rpc-outcome'
import type { Versions } from '@/lib/utils/setting'

type Member = { id: string; display_name: string; offline_trip_id?: string | null; deleted_at?: string | null; is_manager?: boolean; setting_versions?: Versions; manager_versions?: Versions; hidden?: boolean; blocked?: boolean }

type Props = {
  tripId: string
  members: Member[]
  currentUserId: string
  inviteUrl: string
  creatorId: string
  /** 建立者或管理者:合併、解除綁定、專屬連結、臨時成員的照片(後端也會擋);任何成員都能新增、改名、刪除臨時成員 */
  canManage: boolean
  /** 還有還款要確認的人 */
  pendingReceivers: string[]
  /** 建立者和管理者才拿得到(trip_member_bindings) */
  bindings: Binding[]
  /** 成員 id → 照片網址;沒有照片的人不在裡面。App 不放照片,不會給 */
  photos?: Record<string, string>
  /** The app: the list and what can be done are the page itself, and links go through the phone's share sheet. Answers whether it opened. */
  share?: (url: string) => Promise<boolean>
}

/** Nobody knows whether there is a new link by now. Another one would end it, and any link given to somebody since. */
const MAYBE_NEW_LINK = '剛才可能已經產生新連結，所以之前給過的連結可能失效了。還要給對方連結的話，請再產生一次。'
const NOT_A_GUEST = '這位臨時成員已經不在了，可能剛剛已經合併、被本人接手或刪除。請關閉後看最新的成員。'

const inputClass =
  'w-full bg-fill border-0 rounded-[10px] px-3 py-2.5 text-sm text-ink placeholder:text-ink-4 focus:outline-none focus:ring-2 focus:ring-accent/35'

const toolClass =
  'min-h-11 min-w-11 rounded-lg text-left text-base font-semibold text-accent-deep focus-visible:outline-2 focus-visible:outline-accent'

type Dialog =
  | { kind: 'list' }
  | { kind: 'add' }
  | { kind: 'managers' }
  | { kind: 'merge-pick' }
  | { kind: 'merge-ask' }
  | { kind: 'member'; member: Member }
  | { kind: 'bound'; member: Member; binding: Binding }
  /** Anybody else with an account: there is only reporting */
  | { kind: 'other'; member: Member }
  // `members` as they were on opening: the result still names someone who is gone after the refresh
  | { kind: 'merge'; member: Member; members: Member[]; candidates: MergeCandidate[] }
  | null

/** Somebody in an open dialog, by the name that is shown by now: reporting hides it while the dialog stays open. */
export function asSeenNow(members: Member[], opened: Member): Member {
  const now = members.find(m => m.id === opened.id)
  return now ? { ...opened, display_name: now.display_name, hidden: now.hidden, blocked: now.blocked } : opened
}

/** 一列三個入口:成員名單(點別人看小卡)、「＋ 成員」選單、操作紀錄 */
export function TripMembers({ tripId, members, currentUserId, inviteUrl, creatorId, canManage, pendingReceivers, bindings, photos = {}, share }: Props) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle')
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [dialog, setDialog] = useState<Dialog>(null)
  const [name, setName] = useState('')
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [claim, setClaim] = useState<{ url: string; copied: boolean } | null>(null)
  const { run: send, busy: isPending, trouble, setTrouble } = useWrite()
  /** Of the name in the open dialog */
  const rename = useRef(newAttempt(undefined))
  const addButton = useRef<HTMLButtonElement>(null)
  /** What opened the dialog. A merge or undo may remove it, then 「＋ 成員」 takes the focus. */
  const opener = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (dialog || !opener.current) return
    const target = opener.current.isConnected ? opener.current : addButton.current
    opener.current = null
    target?.focus()
  }, [dialog])

  // Accounts still in use; a deleted one stays in the trip as a name only.
  const candidates: MergeCandidate[] = members
    .filter(m => !m.offline_trip_id && !m.deleted_at)
    .map(m => ({ id: m.id, name: m.display_name, boundTo: bindings.find(b => b.user_id === m.id)?.offline_name ?? null }))
  const isCreator = currentUserId === creatorId
  const guests = members.filter(m => m.offline_trip_id)
  const creator = members.find(m => m.id === creatorId && !m.deleted_at)
  const managers = members.filter(m => m.is_manager)
  const canMerge = canManage && candidates.some(c => c.boundTo === null)

  const copy = (url: string) => navigator.clipboard.writeText(url)

  function copyInvite() {
    setMenuOpen(false)
    copy(inviteUrl)
      .then(() => setCopyState('copied'))
      .catch(() => setCopyState('error'))
      .finally(() => {
        if (resetTimer.current) clearTimeout(resetTimer.current)
        resetTimer.current = setTimeout(() => setCopyState('idle'), 2000)
      })
  }

  function open(next: Dialog) {
    if (!dialog) {
      // Safari does not focus a clicked button: then the body is active.
      const active = document.activeElement
      opener.current = !menuOpen && active instanceof HTMLElement && active !== document.body ? active : addButton.current
    }
    setMenuOpen(false)
    setTrouble(null)
    setConfirmRemove(false)
    setClaim(null)
    setLooked(false)
    setName(next?.kind === 'member' ? nameToEdit(next.member) : '')
    if (next?.kind === 'member') rename.current = newAttempt(next.member.setting_versions)
    setDialog(next)
  }

  /** An answer only concerns the dialog it was asked from, which may be closed by then. */
  const [askedFrom, setAskedFrom] = useState<Dialog>(null)
  const run = (action: () => Promise<object>) => {
    const mine = dialog
    setAskedFrom(mine)
    void send(action, () => setDialog(current => current === mine ? null : current))
  }

  /** The dialog as it is when an answer comes; null = closed, or the page was left */
  const shown = useRef<Dialog>(null)
  useEffect(() => { shown.current = dialog; return () => { shown.current = null } }, [dialog])

  /** The app only: for whom a link was asked without seeing the answer. What became of it has to be looked at before there is another one. */
  const [lookFirst, setLookFirst] = useState(() => guests.filter(m => linkAsked.has(currentUserId, m.id)).map(m => m.id))
  const [looked, setLooked] = useState(false)
  const [inviteStuck, setInviteStuck] = useState(false)

  function asked(offlineId: string, open: boolean) {
    linkAsked[open ? 'add' : 'drop'](currentUserId, offlineId)
    setLookFirst(now => [...now.filter(id => id !== offlineId), ...(open ? [offlineId] : [])])
  }

  function issueClaim(offlineId: string) {
    const mine = dialog
    setAskedFrom(mine)
    setLooked(false)
    if (share) asked(offlineId, true)
    void send(async () => {
      const reply = await write('createMemberClaim', offlineId)
      if (share && isTrouble(reply)) {
        if (reply.unsure) setClaim(null)
        else asked(offlineId, false)
      }
      return reply
    }, async ({ url }) => {
      if (share) {
        // Made, but nobody saw it: no share sheet out of nowhere, and the next time it is to be looked at first.
        if (shown.current !== mine) return
        asked(offlineId, false)
      }
      const copied = await (share ? share(url) : copy(url).then(() => true, () => false))
      setClaim({ url, copied })
    }, false)
  }

  const member = dialog?.kind === 'member' ? asSeenNow(members, dialog.member) : null
  const person = dialog?.kind === 'other' || dialog?.kind === 'bound' ? asSeenNow(members, dialog.member) : null
  const own = askedFrom === dialog ? trouble : null
  // Not while this very card waits for the answer
  const mustLook = !!member && lookFirst.includes(member.id) && !(isPending && askedFrom === dialog)
  const isGuest = guests.some(m => m.id === member?.id)
  const list = (
    <ul className="flex flex-col gap-1">
      {members.map(m => {
        const offline = !!m.offline_trip_id
        const binding = bindings.find(b => b.user_id === m.id)
        const about = offline ? '臨時成員' : binding ? `綁定自「${binding.offline_name}」` : m.id === creatorId && !m.deleted_at ? '建立者' : m.is_manager ? '管理者' : ''
        const row = (
          <>
            <MemberAvatar id={m.id} name={m.display_name} photo={photos[m.id]} guest={offline} self={m.id === currentUserId} className="text-lg" />
            <span className="min-w-0 flex-1">
              <span className="block font-semibold wrap-anywhere">{m.display_name}{m.id === currentUserId && '（你）'}</span>
              {about && <span className="block text-base text-ink-2 wrap-anywhere">{about}</span>}
            </span>
          </>
        )
        return (
          <li key={m.id}>
            {offline || binding || (m.id !== currentUserId && !m.deleted_at) ? (
              <button
                type="button"
                onClick={() => open(binding ? { kind: 'bound', member: m, binding } : { kind: offline ? 'member' : 'other', member: m })}
                aria-label={offline ? `${m.display_name}（臨時成員）` : binding && `${m.display_name}（綁定自「${binding.offline_name}」）`}
                className="flex w-full min-h-14 items-center gap-3 rounded-xl px-2 py-2 text-left hover:bg-fill focus-visible:outline-2 focus-visible:outline-accent"
              >
                {row}
                <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="hidden size-4 shrink-0 text-ink-4 @[12rem]:block">
                  <path d="M9 18l6-6-6-6" />
                </svg>
              </button>
            ) : <div className="flex min-h-14 items-center gap-3 px-2 py-2">{row}</div>}
          </li>
        )
      })}
    </ul>
  )
  const actions: { name: string; about: string; opens: Dialog }[] = [
    { name: '新增臨時成員', about: '沒有帳號或還沒加入的人，例如長輩', opens: { kind: 'add' } },
    ...(guests.length > 0 ? [{ name: '合併重複成員', about: '臨時成員已經用自己的帳號加入了', opens: { kind: canManage ? 'merge-pick' : 'merge-ask' } as Dialog }] : []),
    ...(isCreator ? [{ name: '設定管理者', about: '請別人幫忙處理臨時成員', opens: { kind: 'managers' } as Dialog }] : []),
  ]

  return (
    <div className={share ? '' : 'relative flex flex-wrap items-center justify-between gap-x-2 border-b border-edge py-1'}>
      {share && (
        <div className="flex flex-col gap-4">
          <div className="@container rounded-2xl bg-white p-2 shadow-card">{list}</div>
          <div className="flex flex-col gap-1 rounded-2xl bg-white p-2 shadow-card">
            <ActionRow name="傳送邀請連結" about="對方用自己的帳號加入" onPress={() => void share(inviteUrl).then(opened => setInviteStuck(!opened))} />
            {inviteStuck && (
              <label className="px-3 pb-2 text-base text-ink-2">
                現在打不開分享選單，請手動複製這條連結
                <input readOnly value={inviteUrl} onFocus={e => e.currentTarget.select()} className={`mt-1 ${inputClass}`} />
              </label>
            )}
            {actions.map(({ name, about, opens }) => <ActionRow key={name} name={name} about={about} onPress={() => open(opens)} />)}
          </div>
        </div>
      )}
      {!share && <>
      <button type="button" onClick={() => open({ kind: 'list' })} aria-haspopup="dialog" className={toolClass}>
        {members.length} 人{guests.length > 0 && `含 ${guests.length} 位臨時成員`}
      </button>

      <div>
        <button
          ref={addButton}
          type="button"
          onClick={() => setMenuOpen(o => !o)}
          aria-expanded={menuOpen}
          aria-haspopup="menu"
          className={`${toolClass} ${copyState === 'copied' ? 'text-gain!' : copyState === 'error' ? 'text-owe!' : ''}`}
        >
          {copyState === 'copied' ? '✓ 已複製邀請連結' : copyState === 'error' ? '複製失敗' : '＋ 成員'}
        </button>
        {menuOpen && (
          <>
            <div className="fixed inset-0 z-40" onClick={() => setMenuOpen(false)} aria-hidden="true" />
            <div role="menu" className="absolute right-0 top-full mt-1.5 z-50 w-56 max-w-[calc(100vw-2.5rem)] bg-white rounded-xl shadow-card-hover py-1.5">
              <button role="menuitem" type="button" onClick={copyInvite}
                className="w-full text-left px-3.5 py-2.5 hover:bg-fill transition-colors">
                <span className="block text-[13.5px] text-ink">複製邀請連結</span>
                <span className="block text-[11.5px] text-ink-4">對方用自己的帳號加入</span>
              </button>
              {actions.map(({ name, about, opens }) => (
                <button key={name} role="menuitem" type="button" onClick={() => open(opens)}
                  className="w-full text-left px-3.5 py-2.5 hover:bg-fill transition-colors">
                  <span className="block text-[13.5px] text-ink">{name}</span>
                  <span className="block text-[11.5px] text-ink-4">{about}</span>
                </button>
              ))}
            </div>
          </>
        )}
      </div>

      <Link href={`/trips/${tripId}/activity`} className={`${toolClass} inline-flex items-center no-underline!`}>操作紀錄</Link>
      </>}

      {dialog?.kind === 'list' && (
        <MemberSheet title={`成員 ${members.length} 人`} step="list" onClose={() => setDialog(null)}>
          {list}
        </MemberSheet>
      )}

      {dialog?.kind === 'other' && (
        <MemberSheet title={person!.display_name} step="other" onClose={() => setDialog(null)}>
          <AboutMember tripId={tripId} member={person!} onDone={() => setDialog(null)} />
        </MemberSheet>
      )}

      {dialog?.kind === 'bound' && (
        <BoundMember
          tripId={tripId}
          member={{ id: person!.id, name: person!.display_name, hidden: person!.hidden, blocked: person!.blocked }}
          binding={person!.hidden ? { ...dialog.binding, offline_name: HIDDEN_NAME } : dialog.binding}
          self={dialog.member.id === currentUserId}
          isCreator={isCreator}
          blocked={releaseBlock({
            creatorGone: !creator,
            targetIsManager: dialog.member.is_manager === true,
            self: dialog.member.id === currentUserId,
            hasPending: pendingReceivers.includes(dialog.member.id),
          })}
          onClose={() => setDialog(null)}
        />
      )}

      {dialog?.kind === 'merge-pick' && (
        <PickOffline
          guests={guests.map(m => ({ id: m.id, name: m.display_name, photo: photos[m.id] }))}
          onPick={id => {
            const picked = guests.find(m => m.id === id)
            if (picked) open({ kind: 'merge', member: picked, members, candidates })
          }}
          onClose={() => setDialog(null)}
        />
      )}

      {dialog?.kind === 'merge-ask' && (
        <AskToMerge creatorName={creator?.display_name ?? null} managerNames={managers.map(m => m.display_name)} onClose={() => setDialog(null)} />
      )}

      {dialog?.kind === 'managers' && (
        <ManagerSettings
          tripId={tripId}
          members={members.filter(m => m.id !== creatorId && !m.offline_trip_id && !m.deleted_at)
            .map(m => ({ id: m.id, name: m.display_name, photo: photos[m.id], manager: m.is_manager === true, versions: m.manager_versions }))}
          onClose={() => setDialog(null)}
        />
      )}

      {dialog?.kind === 'merge' && (
        <MergeMember
          tripId={tripId}
          offline={{ id: dialog.member.id, name: dialog.member.display_name }}
          candidates={dialog.candidates}
          members={dialog.members.map(m => ({ id: m.id, name: m.display_name }))}
          currentUserId={currentUserId}
          onClose={() => setDialog(null)}
        />
      )}

      {(dialog?.kind === 'add' || dialog?.kind === 'member') && (
        <div
          className="fixed inset-0 bg-ink/40 flex items-end sm:items-center justify-center z-50 sm:p-4"
          onClick={() => setDialog(null)}
        >
          <form
            role="dialog"
            aria-modal="true"
            aria-labelledby="member-dialog-title"
            className="bg-white text-ink rounded-t-2xl sm:rounded-2xl w-full max-w-md p-5 sm:p-6 flex flex-col gap-4 max-h-[96dvh] overflow-y-auto"
            onClick={e => e.stopPropagation()}
            onSubmit={e => {
              e.preventDefault()
              run(() => member
                ? rename.current(name, stamp => write('renameOfflineMember', stamp, tripId, member.id, name))
                : write('addOfflineMember', tripId, name))
            }}
          >
            <div className="flex items-center justify-between">
              <h2 id="member-dialog-title" className="font-bold text-[17px]">
                {member ? member.display_name : '新增臨時成員'}
                {member && <span data-aside className="ml-2 align-middle text-[11px] font-medium text-ink-3 border border-dashed border-ink-4 rounded-full px-2 py-0.5">臨時成員</span>}
              </h2>
              <button type="button" onClick={() => setDialog(null)}
                className="text-[13px] text-ink-4 hover:text-ink-2 p-1 transition-colors">
                取消
              </button>
            </div>

            <p className="text-xs text-ink-4 bg-fill rounded-xl px-3.5 py-2.5">
              臨時成員不用帳號、不用登入，可以當付款人和分攤人。分攤給他的費用會直接計入結算，由記帳的人負責，紀錄頁會留下是誰記的。
            </p>

            {member && canManage && !share && (
              <AvatarEditor id={member.id} name={member.display_name} photo={photos[member.id] ?? null} guest />
            )}

            <div>
              <label htmlFor="member-name" className="block text-xs font-medium text-ink-3 mb-1.5">名字</label>
              <input
                id="member-name"
                value={name}
                onChange={e => setName(e.target.value)}
                maxLength={20}
                required
                autoFocus
                placeholder={member?.hidden ? '名字已收起，要改請填新的' : '例如：媽媽'}
                className={inputClass}
              />
            </div>

            <TroubleNote
              trouble={own ?? (looked ? { error: isGuest ? MAYBE_NEW_LINK : NOT_A_GUEST } : mustLook ? { error: UNSURE, unsure: true } : null)}
              onChange={left => {
                if (mustLook && !left) { asked(member.id, false); setLooked(true) }
                setAskedFrom(dialog)
                setTrouble(left)
              }}
            />

            <button
              type="submit"
              disabled={isPending || !name.trim() || (!!member && !trouble && name.trim() === member.display_name)}
              className="w-full rounded-xl bg-accent text-white text-sm font-semibold py-3 hover:bg-accent-deep transition-colors disabled:opacity-50"
            >
              {isPending ? '處理中…' : member ? '儲存名字' : '新增'}
            </button>

            {member && canMerge && (
              <button
                type="button"
                disabled={isPending}
                onClick={() => open({ kind: 'merge', member, members, candidates })}
                className="w-full min-h-11 rounded-xl text-sm font-semibold px-3 py-2.5 text-accent bg-accent/10 hover:bg-accent/15 transition-colors disabled:opacity-50"
              >
                這位已經用自己的帳號加入了
              </button>
            )}

            {member?.hidden && <HiddenName tripId={tripId} member={member} onDone={() => setDialog(null)} />}
            {member && <ReportButton kind="member" tripId={tripId} targetId={member.id} label="檢舉這位成員的名字"
              // Not what was typed meanwhile, only the name that is hidden now
              onSent={() => setName(typed => (typed === member.display_name ? '' : typed))} />}

            {member && canManage && (
              <div className="border-t border-edge pt-4 flex flex-col gap-2">
                <button
                  type="button"
                  disabled={isPending || mustLook || (looked && !isGuest)}
                  onClick={() => issueClaim(member.id)}
                  className="w-full rounded-xl text-sm font-semibold py-2.5 text-accent bg-accent/10 hover:bg-accent/15 transition-colors disabled:opacity-50"
                >
                  {claim ? '重新產生專屬綁定連結' : '產生專屬綁定連結'}
                </button>
                {claim && askedFrom === dialog ? (
                  <div className="text-xs text-ink-3 bg-fill rounded-xl px-3.5 py-2.5 flex flex-col gap-1">
                    <span className="font-medium text-ink-2">{!claim.copied ? '請手動複製這條連結' : share ? '傳給本人或幫他操作的家人' : '✓ 已複製，傳給本人或幫他操作的家人'}</span>
                    <input readOnly value={claim.url} aria-label="專屬綁定連結" onFocus={e => e.currentTarget.select()}
                      className="w-full bg-white rounded-md px-2 py-1.5 text-[11.5px] text-ink-2 font-mono" />
                    {share && <button type="button" onClick={() => void share(claim.url)} className="min-h-11 self-start text-base font-semibold text-accent-deep">再傳一次同一條連結</button>}
                    <span>7 天內有效，只能用一次；重新產生後舊連結會失效。</span>
                  </div>
                ) : (
                  <p className="text-xs text-ink-4">對方打開連結、登入後，「{member.display_name}」的帳目就會接到他的帳號上。已經加入這個帳本的人不能用，請按上面的「這位已經用自己的帳號加入了」。還沒加入的人也可以用一般邀請連結，加入時選自己的名字。如果建立者或其他管理者已經給過他連結，產生新的會讓舊的失效。</p>
                )}
              </div>
            )}
            {member && !canManage && (
              <p className="border-t border-edge pt-4 text-xs text-ink-4">
                {member.display_name}用邀請連結加入時，選自己的名字，原本的帳目就會接到他的帳號上。如果他已經加入了，{whoCanMerge(creator?.display_name ?? null, managers.length > 0)}。
              </p>
            )}
            {member && !confirmRemove && (
              <button
                type="button"
                disabled={isPending}
                onClick={() => { setTrouble(null); setConfirmRemove(true) }}
                className="w-full rounded-xl text-sm font-semibold py-2.5 text-owe hover:bg-owe/5 transition-colors disabled:opacity-50"
              >
                刪除這位成員
              </button>
            )}
            {member && confirmRemove && (
              <div role="group" aria-label="確認刪除" className="bg-owe/5 rounded-xl p-3 flex flex-col gap-2.5">
                <p className="text-sm text-ink">確定要刪除「{member.display_name}」嗎？刪除後無法復原。還有帳目（付款或分攤）的成員不能刪除，要先修改或刪除那些帳目。</p>
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={isPending}
                    onClick={() => setConfirmRemove(false)}
                    className="flex-1 rounded-lg text-sm font-medium py-2 text-ink-2 bg-white hover:bg-fill transition-colors disabled:opacity-50"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={isPending}
                    onClick={() => run(() => write('removeOfflineMember', tripId, member.id, member.display_name))}
                    className="flex-1 rounded-lg text-sm font-semibold py-2 text-white bg-owe hover:opacity-90 transition-opacity disabled:opacity-50"
                  >
                    {isPending ? '刪除中…' : '確定刪除'}
                  </button>
                </div>
              </div>
            )}
          </form>
        </div>
      )}
    </div>
  )
}

/** One thing to do on the page of the app */
function ActionRow({ name, about, onPress }: { name: string; about: string; onPress: () => void }) {
  return (
    <button type="button" onClick={onPress} aria-haspopup="dialog" className="min-h-14 w-full rounded-xl px-3 py-2 text-left focus-visible:outline-2 focus-visible:outline-accent">
      <span className="block font-semibold text-accent-deep">{name}</span>
      <span className="block text-base text-ink-2">{about}</span>
    </button>
  )
}
