'use client'

import { useId, useState, useSyncExternalStore } from 'react'
import { useRouter } from 'next/navigation'
import { MemberAvatar } from '@/components/MemberAvatar'
import { TroubleNote } from '@/components/TroubleNote'
import { useShowDone } from '@/lib/use-write'
import { isTrouble, write, type Trouble } from '@/lib/write'
import type { MergeError } from '@/lib/utils/member-merge'
import { formatExpenseDateTime } from '@/lib/utils/datetime'
import { balanceText, choiceText, mergeError, moneyText, selfRepaymentText, summarizeNets, type MergeChoice, type MergeChoices, type MergeExpense, type MergePreview } from '@/lib/utils/member-merge'
import { createMergeSession, type MergeSession, type MergeState } from '@/lib/utils/merge-session'
import { refreshInPlace } from '@/lib/utils/refresh'
import { MemberSheet, MoneyText, primaryClass, quietClass, SheetAlert } from './MemberSheet'

export type MergeCandidate = {
  id: string
  name: string
  /** Name of the 臨時成員 this account already took over: it can't take another */
  boundTo: string | null
}

type Props = {
  tripId: string
  offline: { id: string; name: string }
  /** Accounts in the trip */
  candidates: MergeCandidate[]
  /** Everyone in the trip, for names and for counting who stays the same */
  members: { id: string; name: string }[]
  currentUserId: string
  exchangeRate: number | null
  onClose: () => void
}

/** A reply without a code never came from the merge itself: leave the wording to the session. */
function coded<Reply extends object>(reply: Reply | Trouble): Exclude<Reply, Trouble> | MergeError {
  if (isTrouble(reply) && !('code' in reply)) throw new Error(reply.error)
  return reply as Exclude<Reply, Trouble> | MergeError
}

/** 「這位已經用自己的帳號加入了」: pick the account → see what changes → merge. */
export function MergeMember({ tripId, offline, candidates, members, currentUserId, exchangeRate, onClose }: Props) {
  const router = useRouter()
  const [target, setTarget] = useState<MergeCandidate | null>(null)
  const [session, setSession] = useState<MergeSession | null>(null)
  const [done, setDone] = useState(false)
  const { showDone, showing: isPending } = useShowDone()

  function showPreview() {
    if (!target) return
    const next = createMergeSession({
      fetchPreview: async picked => coded(await write('previewMemberMerge', tripId, offline.id, target.id, picked)),
      merge: async preview => coded(await write('mergeOfflineMember', tripId, offline.id, target.id, preview.version, preview.choices)),
      thrown: sent => mergeError(null, sent),
      onStale: () => void refreshInPlace(() => router.refresh(), true),
    })
    setSession(next)
    void next.load()
  }

  async function confirm() {
    if (!session) return
    if (await session.confirm() !== null) await showDone(() => setDone(true), 'stay')
  }

  const self = target?.id === currentUserId
  const targetName = target ? (self ? `${target.name}（你）` : target.name) : ''

  if (done && target) {
    return (
      <MemberSheet title="合併好了" step="done" onClose={onClose}>
        <div className="flex flex-col items-center gap-3 py-2 text-center">
          <MemberAvatar id={target.id} name={target.name} self={self} className="text-3xl" />
          <p className="text-lg font-semibold wrap-anywhere text-pretty">「{offline.name}」的帳都算到{targetName}身上了。</p>
          <p className="text-ink-2 text-pretty">之後想改回來，點成員列裡{self ? '你自己' : target.name}的頭像，再按「復原合併」。</p>
        </div>
        <button type="button" onClick={onClose} className={primaryClass}>知道了</button>
      </MemberSheet>
    )
  }

  if (session && target) {
    return (
      <MemberSheet title="合併前先看一下" step="preview" busy={isPending} onClose={onClose}>
        <Review
          session={session}
          offline={offline}
          target={target}
          members={members}
          currentUserId={currentUserId}
          exchangeRate={exchangeRate}
          isPending={isPending}
          confirmLabel={`把「${offline.name}」合併到 ${targetName}`}
          onConfirm={() => void confirm()}
          onBack={() => setSession(null)}
        />
      </MemberSheet>
    )
  }

  return (
    <MemberSheet title={`「${offline.name}」是下面哪一位？`} step="pick" onClose={onClose}>
      <form className="flex flex-col gap-5" onSubmit={e => { e.preventDefault(); showPreview() }}>
        <fieldset className="flex flex-col gap-1">
          <legend className="mb-2 text-ink-2 text-pretty">選他自己的帳號。下一步會先給你看金額怎麼變，還不會合併。</legend>
          {candidates.map(c => (
            <label key={c.id}
              className={`flex min-h-14 items-center gap-3 rounded-xl px-3 py-2 has-checked:bg-accent/10 has-focus-visible:outline-2 has-focus-visible:outline-accent ${c.boundTo === null ? 'cursor-pointer hover:bg-fill' : ''}`}>
              <input type="radio" name="merge-target" value={c.id} required disabled={c.boundTo !== null}
                checked={target?.id === c.id} onChange={() => setTarget(c)} className="size-5 shrink-0 accent-accent outline-none" />
              <MemberAvatar id={c.id} name={c.name} self={c.id === currentUserId} className="text-xl" />
              <span className="flex min-w-0 flex-col">
                <span className={`font-semibold wrap-anywhere ${c.boundTo === null ? '' : 'text-ink-2'}`}>{c.name}{c.id === currentUserId && '（你）'}</span>
                {c.boundTo !== null && <span className="text-base text-ink-2 text-pretty wrap-anywhere">不能選：已經接過「{c.boundTo}」的帳，一個帳號只能接一位</span>}
              </span>
            </label>
          ))}
        </fieldset>
        <p role="status" className={self ? 'rounded-xl bg-fill px-3.5 py-3 text-pretty' : 'sr-only'}>
          {self && `你選的是你自己。「${offline.name}」的帳會算到你身上。`}
        </p>
        <button type="submit" disabled={!target} className={primaryClass}>下一步，看金額怎麼變</button>
      </form>
    </MemberSheet>
  )
}

type ReviewProps = Pick<Props, 'offline' | 'members' | 'currentUserId' | 'exchangeRate'> & {
  session: MergeSession
  target: MergeCandidate
  isPending: boolean
  confirmLabel: string
  onConfirm: () => void
  onBack: () => void
}

function Review({ session, offline, target, members, currentUserId, exchangeRate, isPending, confirmLabel, onConfirm, onBack }: ReviewProps) {
  const state = useSyncExternalStore(session.subscribe, session.getState, session.getState)
  const { preview, loading, outdated, error, final } = state
  const busy = isPending || state.merging
  const [looked, setLooked] = useState<Trouble | null>(null)

  return (
    <>
      {outdated && <SheetAlert>{outdated}</SheetAlert>}
      {preview ? (
        <MergeReview
          preview={preview}
          state={state}
          offline={offline}
          target={target}
          members={members}
          currentUserId={currentUserId}
          exchangeRate={exchangeRate}
          disabled={busy}
          onChoose={(id, choice) => void session.choose(id, choice)}
        />
      ) : loading && <p className="py-10 text-center text-ink-2">正在算合併後的金額…</p>}
      <p role="status" className="sr-only">{loading ? '正在重新計算' : preview ? '金額已經更新' : ''}</p>
      {error && (state.unsure
        ? <TroubleNote key={error} trouble={looked ?? { error, unsure: true }} onChange={left => setLooked(left ?? { error: '下面是最新的資料。還沒合併的話，可以再按一次。' })} />
        : <SheetAlert>{error}</SheetAlert>)}
      <div className="flex flex-col gap-2">
        {preview && (
          <button type="button" disabled={busy || loading} onClick={() => { setLooked(null); onConfirm() }} className={primaryClass}>
            {busy ? '合併中…' : loading ? '重新計算中…' : confirmLabel}
          </button>
        )}
        {!preview && !loading && !final && (
          <button type="button" onClick={() => void session.load()} className={primaryClass}>再試一次</button>
        )}
        <button type="button" disabled={busy} onClick={onBack} className={quietClass}>回上一步</button>
      </div>
    </>
  )
}

type MergeReviewProps = Pick<ReviewProps, 'offline' | 'target' | 'members' | 'currentUserId' | 'exchangeRate'> & {
  preview: MergePreview
  state: Pick<MergeState, 'picked' | 'loading'>
  disabled: boolean
  onChoose: (expenseId: string, choice: MergeChoice) => void
}

/** The three answers, in this order: who joins whom, which records, whose money. */
export function MergeReview({ preview, state, offline, target, members, currentUserId, exchangeRate, disabled, onChoose }: MergeReviewProps) {
  const names = new Map(members.map(m => [m.id, m.name]))
  const plainName = (id: string) => names.get(id) ?? '其他成員'
  const nameOf = (id: string) => (id === currentUserId ? '你' : plainName(id))
  const { changes, unchanged, absorbed } = summarizeNets(preview.nets, {
    memberIds: members.map(m => m.id), offlineId: offline.id, userId: target.id, exchangeRate,
  })
  // Zero does not tell "settled" from "never had a record", which is common for
  // an account whose records were all kept under the placeholder.
  const reopenedOthers = changes.filter(c => c.reopened && c.userId !== target.id)
  const reopenedTarget = changes.some(c => c.reopened && c.userId === target.id)
  const locked = preview.settlements.filter(s => s.becomes_locked && !s.becomes_self)
  const states = ['approved', 'pending', 'rejected'] as const
  const knownState = (s: MergePreview['settlements'][number]) => states.find(state => state === s.status) ?? null
  const between = [...states, null]
    .map(status => ({ status, rows: preview.settlements.filter(s => s.becomes_self && knownState(s) === status) }))
    .filter(group => group.rows.length > 0)
  // The nets are exact. A repayment to oneself no longer makes anybody count as
  // done (settlement-view.ts), so what is asked can move although they do not.
  const mayDiffer = (changes.length === 0 || unchanged > 0) && between.some(group => group.status === 'approved')
  // Quoted, because the 臨時成員 often has the same name as the account
  const beforeName = (id: string) => (id === offline.id ? `「${offline.name}」` : nameOf(id))
  const afterName = (id: string) => nameOf(id === offline.id ? target.id : id)

  return (
    <>
      <section aria-label="誰併到誰" className="flex flex-col gap-3 text-center">
        <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-start gap-2 font-semibold @max-[15rem]:flex @max-[15rem]:flex-col @max-[15rem]:items-center">
          <Face id={offline.id} name={offline.name} guest />
          <span className="flex flex-col items-center pt-3 text-base text-ink-2 @max-[15rem]:pt-0">
            併到
            <svg aria-hidden="true" viewBox="0 0 48 18" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" className="h-[18px] w-12 @max-[15rem]:my-3 @max-[15rem]:rotate-90">
              <path d="M3 9H44M36 2L44 9L36 16" />
            </svg>
          </span>
          <Face id={target.id} name={target.id === currentUserId ? `${target.name}（你）` : target.name} self={target.id === currentUserId} />
        </div>
        <p className="text-ink-2 text-pretty wrap-anywhere">合併後只剩{target.name}一個人，「{offline.name}」不會再出現在成員裡。</p>
      </section>

      <Duplicates preview={preview} state={state} offline={offline} targetId={target.id} nameOf={nameOf} plainName={plainName} disabled={disabled} onChoose={onChoose} />

      <section aria-labelledby="merge-money" aria-busy={state.loading} className={`border-t border-edge pt-5 transition-opacity ${state.loading ? 'opacity-50' : ''}`}>
        <h3 id="merge-money" className="text-lg font-bold">誰的錢會變</h3>
        {(reopenedOthers.length > 0 || reopenedTarget) && (
          <div className="mt-2 flex flex-col gap-1.5 rounded-xl bg-owe/5 px-3.5 py-3 text-pretty wrap-anywhere">
            {reopenedOthers.length > 0 && (
              <p><strong className="font-semibold">注意：{reopenedOthers.map(c => nameOf(c.userId)).join('、')}原本已經結清</strong>，合併後會再出現差額，要再結一次。</p>
            )}
            {reopenedTarget && (
              <p><strong className="font-semibold">注意：{nameOf(target.id)}自己原本不用付也不用收</strong>，接了「{offline.name}」的帳以後會有差額，要再結一次。</p>
            )}
          </div>
        )}
        <ul>
          {changes.map(c => (
            <li key={c.userId} className="flex items-start gap-3 py-3 @max-[15rem]:flex-col @max-[15rem]:gap-1.5">
              <MemberAvatar id={c.userId} name={plainName(c.userId)} self={c.userId === currentUserId} className="text-lg" />
              <div className="min-w-0 max-w-full">
                <p className="font-semibold wrap-anywhere">{nameOf(c.userId)}</p>
                {c.lines.map(line => (
                  <p key={line.currency} className="tabular-nums not-first-of-type:mt-1.5">
                    <span className="block text-ink-2"><MoneyText>{`原本${balanceText(line.before, line.currency)}`}</MoneyText></span>
                    <span className="block"><span aria-hidden="true">→ </span>之後<strong className={`font-semibold ${line.after < 0 ? 'text-owe' : line.after > 0 ? 'text-gain' : ''}`}><MoneyText>{balanceText(line.after, line.currency)}</MoneyText></strong></span>
                  </p>
                ))}
                {c.userId === target.id && absorbed.length > 0 && (
                  <p className="mt-1.5 text-base text-ink-2 text-pretty wrap-anywhere">
                    <MoneyText>{`「${offline.name}」原本${absorbed.map(n => balanceText(n.before, n.currency)).join('、')}，也併進來了`}</MoneyText>
                  </p>
                )}
              </div>
            </li>
          ))}
        </ul>
        <p className="text-ink-2 text-pretty">
          {changes.length === 0 ? '每個人要付、要收的金額都不變。' : unchanged > 0 && `其他 ${unchanged} 人不變。`}
          {mayDiffer && <MoneyText>金額取整數後，可能會差 NT$1。</MoneyText>}
        </p>
        {locked.length > 0 && (
          <div className="mt-2 text-ink-2 text-pretty wrap-anywhere">
            <p>另外，和「{offline.name}」有關的 {locked.length} 筆還款，合併後會算成{nameOf(target.id)}的，直接當作已確認，不會再問，也不能再刪除：</p>
            <ul className="mt-1 list-disc pl-6">
              {locked.map(s => (
                <li key={s.expense_id}><MoneyText>{`${afterName(s.from_user)}還給${afterName(s.to_user)} ${moneyText(s.amount, s.currency)}`}</MoneyText></li>
              ))}
            </ul>
          </div>
        )}
        {between.map(({ status, rows }) => (
          <div key={status ?? 'other'} className="mt-2 text-ink-2 text-pretty wrap-anywhere">
            <p>{selfRepaymentText(status, rows.length, nameOf(target.id), offline.name)}</p>
            <ul className="mt-1 list-disc pl-6">
              {rows.map(s => (
                <li key={s.expense_id}><MoneyText>{`${beforeName(s.from_user)}還給${beforeName(s.to_user)} ${moneyText(s.amount, s.currency)}`}</MoneyText></li>
              ))}
            </ul>
          </div>
        ))}
      </section>
    </>
  )
}

function Face({ id, name, guest, self }: { id: string; name: string; guest?: boolean; self?: boolean }) {
  return (
    <span className="flex min-w-0 flex-col items-center gap-2">
      <MemberAvatar id={id} name={name} guest={guest} self={self} className="text-2xl" />
      <span className="max-w-full wrap-anywhere">{name}</span>
    </span>
  )
}

type DuplicatesProps = Pick<MergeReviewProps, 'preview' | 'state' | 'offline' | 'disabled' | 'onChoose'> & {
  targetId: string
  nameOf: (id: string) => string
  plainName: (id: string) => string
}

/** Records with a share for both, i.e. one person counted twice. */
function Duplicates({ preview, state, offline, targetId, nameOf, plainName, disabled, onChoose }: DuplicatesProps) {
  const [open, setOpen] = useState(false)
  const listId = useId()
  const { expenses, choices, expense_count: total } = preview
  const resplit = expenses.filter(e => choices[e.expense_id] === 'resplit').length
  const added = expenses.length - resplit

  if (expenses.length === 0) {
    return (
      <section className="border-t border-edge pt-5">
        <h3 className="text-lg font-bold">沒有重複算的帳</h3>
        <p className="mt-1 text-ink-2 text-pretty wrap-anywhere">
          {total > 0 ? `和「${offline.name}」有關的 ${total} 筆帳會改成${nameOf(targetId)}的，每筆的金額不變。` : `「${offline.name}」沒有任何帳。`}
        </p>
      </section>
    )
  }
  return (
    <section className="border-t border-edge pt-5">
      <h3 className="text-lg font-bold text-pretty wrap-anywhere">{expenses.length} 筆帳把「{offline.name}」和{plainName(targetId)}重複算了兩個人</h3>
      <ul className={`mt-1 text-ink-2 ${state.loading ? 'opacity-50' : ''}`}>
        {resplit > 0 && <li>{resplit} 筆：重算成少一個人</li>}
        {added > 0 && <li>{added} 筆：兩份都算給{nameOf(targetId)}</li>}
      </ul>
      <button type="button" aria-expanded={open} aria-controls={listId} onClick={() => setOpen(o => !o)}
        className="-ml-2 mt-1 inline-flex min-h-11 items-center gap-1.5 rounded-lg px-2 font-semibold text-accent-deep hover:bg-accent/5 focus-visible:outline-2 focus-visible:outline-accent">
        {open ? '收起來' : '一筆一筆看，或改選'}
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className={`size-4 ${open ? 'rotate-180' : ''}`}>
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      <ul id={listId} hidden={!open}>
        {expenses.map(e => (
          <DuplicateExpense key={e.expense_id} expense={e} chosen={chosenFor(e, state.picked, choices)}
            offlineId={offline.id} targetId={targetId} nameOf={nameOf} disabled={disabled} onChoose={onChoose} />
        ))}
      </ul>
    </section>
  )
}

const chosenFor = (e: MergeExpense, picked: MergeChoices, choices: MergeChoices) => picked[e.expense_id] ?? choices[e.expense_id]

function DuplicateExpense({ expense, chosen, offlineId, targetId, nameOf, disabled, onChoose }: {
  expense: MergeExpense
  chosen: MergeChoice
  offlineId: string
  targetId: string
  nameOf: (id: string) => string
  disabled: boolean
  onChoose: (expenseId: string, choice: MergeChoice) => void
}) {
  const options: [MergeChoice, string][] = [['resplit', '重算成少一個人'], ['add', `兩份都算給${nameOf(targetId)}`]]
  return (
    <li className="border-t border-line py-3 first:border-t-0">
      <fieldset disabled={disabled}>
        <legend className="mb-1 w-full">
          <span className="block font-semibold wrap-anywhere">{expense.title}</span>
          <span className="flex flex-wrap justify-between gap-x-3 text-base text-ink-2 tabular-nums">
            <span>{formatExpenseDateTime(expense.paid_at)}</span>
            <span><MoneyText>{`總共 ${moneyText(expense.amount, expense.currency)}`}</MoneyText></span>
          </span>
        </legend>
        {!expense.counted && <p className="text-base text-ink-2">這筆以前被拒絕過，沒有算進結算。</p>}
        {options.map(([choice, label]) => (
          <label key={choice} className="flex min-h-11 cursor-pointer items-start gap-3 rounded-xl px-2.5 py-2 hover:bg-fill has-checked:bg-accent/10 has-focus-visible:outline-2 has-focus-visible:outline-accent">
            <input type="radio" name={`merge-${expense.expense_id}`} value={choice} checked={chosen === choice}
              onChange={() => onChoose(expense.expense_id, choice)} className="mt-0.5 size-5 shrink-0 accent-accent outline-none" />
            <span className="min-w-0">
              <span className="block font-medium wrap-anywhere">{label}</span>
              <span className="block text-base text-ink-2 tabular-nums text-pretty wrap-anywhere"><MoneyText>{choiceText(expense, choice, { offlineId, userId: targetId, nameOf })}</MoneyText></span>
            </span>
          </label>
        ))}
      </fieldset>
    </li>
  )
}
