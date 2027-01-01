import { useEffect, useRef, useState } from 'react'
import { BlockedInside } from '@/components/blocks/Blocking'
import { TroubleNote } from '@/components/TroubleNote'
import type { AppClaim, AppJoin } from '@/lib/app-ledger'
import { forget, keep, readKept } from '@/lib/submission'
import { useWrite } from '@/lib/use-write'
import { joinView } from '@/lib/utils/join'
import { refreshInPlace } from '@/lib/utils/refresh'
import { write, type Trouble } from '@/lib/write'
import { session } from './boot'
import { invite, inviteIn } from './invite'
import { SiteLinks } from './SiteLinks'
import { useRouter } from 'next/navigation'

const mainButton = 'min-h-14 w-full rounded-xl bg-accent px-4 py-3 text-lg font-semibold text-white wrap-anywhere disabled:opacity-50'
const otherButton = 'min-h-14 w-full rounded-xl bg-white px-4 py-3 text-lg font-medium text-accent-deep shadow-card wrap-anywhere disabled:opacity-50'

function Card({ title, text, children }: { title: string; text?: string; children: React.ReactNode }) {
  return (
    <main className="mx-auto flex max-w-lg flex-col gap-4 px-[20px] pt-[8vh] pb-[max(1.5rem,env(safe-area-inset-bottom))]">
      <div className="text-center">
        <h1 className="text-2xl font-bold leading-snug text-balance wrap-anywhere">{title}</h1>
        {text && <p className="mt-2 text-[1.0625rem] leading-relaxed text-ink-2 text-pretty wrap-anywhere">{text}</p>}
      </div>
      {children}
      <SiteLinks pages={['contact']} />
    </main>
  )
}

/** Only links of our own website. Also for those that open the browser when tapped, as in some other apps. */
export function PasteInvite() {
  const router = useRouter()
  const [text, setText] = useState(invite.get)
  const [wrong, setWrong] = useState(false)
  useEffect(() => invite.onUsed(path => setText(now => inviteIn(now, __SITE__) === path ? '' : now)), [])
  // One was tapped elsewhere while this is on the screen. What somebody is typing stays.
  useEffect(() => invite.onKept((before, text) => setText(now => now === before ? text : now)), [])

  function open(event: React.FormEvent) {
    event.preventDefault()
    const path = inviteIn(text, __SITE__)
    setWrong(!path)
    if (!path) return
    invite.keep(text, session.getState().user)
    router.push(path)
  }

  return (
    <form onSubmit={open} className="mt-auto pt-10">
      <label htmlFor="invite" className="mb-2 block text-base font-semibold text-ink-2">貼上邀請連結</label>
      <div className="flex gap-2">
        <input id="invite" type="text" autoCapitalize="none" autoCorrect="off" autoComplete="off" spellCheck={false} required value={text}
          aria-describedby={wrong ? 'invite-wrong' : undefined} aria-invalid={wrong}
          onChange={e => { setText(e.target.value); setWrong(false); if (!e.target.value) invite.drop() }}
          className="min-h-12 min-w-0 flex-1 rounded-xl border border-edge bg-white px-3.5" />
        <button type="submit" className="min-h-12 shrink-0 rounded-xl bg-white px-5 text-base font-semibold text-accent-deep shadow-card">打開</button>
      </div>
      {wrong && <p id="invite-wrong" role="alert" className="mt-2 text-base text-owe text-pretty">這裡面沒有邀請連結。請回到收到的訊息，複製整條連結再貼一次。</p>}
    </form>
  )
}

/**
 * The answer to an invite may come much later. Once the page was left nobody is
 * moved: the page they are on gets the new data, and the link that worked is
 * gone. Nothing at all happens when somebody else signed in.
 */
function useWorked(path: string) {
  const router = useRouter()
  const here = useRef(false)
  const [me] = useState(() => session.getState().user)
  useEffect(() => { here.current = true; return () => { here.current = false } }, [])
  return (whileHere: () => void) => {
    if (here.current) return whileHere()
    if (session.getState().user !== me) return
    invite.used(path)
    void refreshInPlace(() => router.refresh())
  }
}

/** Words of its own for an unknown outcome, and the page is asked for again when the link turned out different. */
function explained(reply: { tripId: string } | (Trouble & { code?: string }), unsure: string) {
  if ('tripId' in reply) return reply
  if (reply.unsure) return { error: unsure, unsure: true }
  return reply.code && !['NO_ANSWER', 'SIGNED_OUT'].includes(reply.code) ? { error: reply.error, changed: true } : { error: reply.error }
}

/** What /join/<token> is on the website, with the same words. */
export function Join({ data, token }: { data: AppJoin; token: string }) {
  const router = useRouter()
  const { run, busy, trouble, setTrouble } = useWrite()
  const worked = useWorked(`/join/${token}`)
  const [picked, setPicked] = useState<string>()
  const view = joinView(data.candidates, picked)

  function enter(tripId: string) {
    invite.drop()
    router.replace(`/trips/${tripId}`)
  }
  const join = (offlineId: string | null) => void run(async () => {
    const reply = explained(await write('joinTrip', token, offlineId), '不確定有沒有加入。可以再按一次，不會重複加入。')
    // Refused: choose again from what is left.
    if ('changed' in reply) setPicked(undefined)
    return reply
  }, reply => worked(() => enter(reply.tripId)), false)
  const choose = (as?: string) => { setTrouble(null); setPicked(as) }

  const { joined } = data
  if (joined) return (
    <Card title="你已經在這本帳本裡了" text="如果臨時成員的帳還沒接到你身上，請帳本建立者或管理者處理。">
      <button type="button" onClick={() => enter(joined)} className={mainButton}>打開帳本</button>
    </Card>
  )
  const note = <>{data.blocked && <BlockedInside />}<TroubleNote trouble={trouble} onChange={setTrouble} /></>
  if (view.kind === 'confirm') {
    const { offline_id: id, member_name: name } = view.candidate
    return (
      <Card title={`你是「${name}」嗎？`} text={`加入後，「${name}」的帳會算在你身上。`}>
        <p className="text-center text-base leading-relaxed text-ink-3 text-pretty">帳本會改成顯示你帳號的名字，也會通知其他成員。選錯了，可以請帳本建立者或管理者解除。</p>
        {note}
        <button type="button" disabled={busy} onClick={() => join(id)} className={mainButton}>{busy ? '加入中…' : `對，我是「${name}」`}</button>
        <button type="button" disabled={busy} onClick={() => choose()} className={otherButton}>不是，回去重選</button>
      </Card>
    )
  }
  if (view.kind === 'pick') return (
    <Card title="你是裡面的哪一位？" text="帳本裡已經有人幫這些人記帳。請選你自己。">
      {note}
      {view.notice && <p role="alert" className="rounded-xl bg-owe/5 px-3.5 py-3 text-base text-pretty">{view.notice}</p>}
      <ul className="flex flex-col gap-2.5">
        {view.candidates.map(c => (
          <li key={c.offline_id}>
            <button type="button" onClick={() => choose(c.offline_id)} className="flex min-h-[3.75rem] w-full items-center justify-between gap-3 rounded-xl border border-edge bg-white px-4 py-3 text-left">
              <span className="min-w-0 text-xl font-semibold wrap-anywhere">{c.member_name}</span>
              <span className="shrink-0 text-base text-ink-3">{c.expense_count} 筆帳</span>
            </button>
          </li>
        ))}
      </ul>
      <button type="button" onClick={() => choose('new')} className={otherButton}>都不是，我是新成員</button>
    </Card>
  )
  return (
    <Card title="加入帳本" text="加入後就能看到這本帳，也能一起記。">
      {note}
      <button type="button" disabled={busy} onClick={() => join(null)} className={mainButton}>{busy ? '加入中…' : '確認加入'}</button>
      {view.canPick
        ? <button type="button" disabled={busy} onClick={() => choose()} className={otherButton}>回去選名字</button>
        : <p className="text-center text-base leading-relaxed text-ink-3 text-pretty">帳本裡已經有人幫你記帳（例如「媽媽」）？請向帳本建立者或管理者要你的專屬連結，帳目才會接到你身上。</p>}
    </Card>
  )
}

/** What the link showed when it was used, all from one answer of the server, until it is certain what came of that */
type Shown = { trip: string; member: string; since: string }
const claimKey = (user: string, token: string) => `claim:${user}:${token}`

/**
 * The link works once. Used without an answer it looks the same as one that was
 * never any good, so whether I am that member by now has to be asked for.
 */
function useClaim(user: string, token: string) {
  const router = useRouter()
  const writing = useWrite()
  const worked = useWorked(`/claim/${token}`)
  const key = claimKey(user, token)
  const claim = (shown: Shown) => void writing.run(async () => {
    const before = readKept<Shown>(key), kept = before ?? { id: token, sent: shown }
    keep(key, kept)
    const reply = explained(await write('claimMember', token, before?.sent ?? null), '不確定有沒有接手。可以再按一次，不會重複接手。')
    // A later refusal to even ask says nothing about the time before.
    if ('changed' in reply || ('error' in reply && !('unsure' in reply) && !before)) forget(key, kept)
    return reply
  }, reply => worked(() => {
    // Not when it was left: opened again, the link then still leads to the ledger instead of 失效.
    const kept = readKept<Shown>(key)
    if (kept) forget(key, kept)
    invite.drop()
    router.replace(`/trips/${reply.tripId}`)
  }), false)
  return { ...writing, claim }
}

export function Claim({ data, token }: { data: AppClaim; token: string }) {
  const { claim, busy, trouble, setTrouble } = useClaim(data.me, token)
  const { trip_name: trip, member_name: member, current_name: current, seen_at: since } = data
  const router = useRouter()
  if (current) return (
    <Card title="請帳本建立者或管理者處理" text={`你已經用「${current}」的身分加入《${trip}》了，不能自己用連結合併「${member}」的帳目，因為其他人的金額可能會改變。請帳本建立者或管理者處理。`}>
      <button type="button" onClick={() => { invite.drop(); router.replace('/trips') }} className={otherButton}>回到帳本清單</button>
    </Card>
  )
  return (
    <Card title={`以「${member}」的身分加入`} text={`你會加入《${trip}》，沿用 ${data.expense_count} 筆帳目。帳本裡會改顯示你帳號的名字。`}>
      {data.blocked && <BlockedInside />}
      <TroubleNote trouble={trouble} onChange={setTrouble} />
      <button type="button" disabled={busy} onClick={() => claim({ trip, member, since })} className={mainButton}>{busy ? '加入中…' : '確認'}</button>
    </Card>
  )
}

export const wasClaimed = (user: string, token: string): boolean => readKept(claimKey(user, token)) !== null

/** The link does not count any more, but it was sent from here before. */
export function ClaimAgain({ user, token }: { user: string; token: string }) {
  const { claim, busy, trouble, setTrouble } = useClaim(user, token)
  const shown = readKept<Shown>(claimKey(user, token))?.sent
  if (!shown) return <LinkGone text={trouble?.error ?? ''} />
  return (
    <Card title="還不知道有沒有接手成功" text={`上次用這條連結接手《${shown.trip}》的「${shown.member}」時，沒有收到回應。`}>
      <TroubleNote trouble={trouble} onChange={setTrouble} />
      <button type="button" disabled={busy} onClick={() => claim(shown)} className={mainButton}>{busy ? '查看中…' : '看看結果'}</button>
    </Card>
  )
}

export function LinkGone({ text }: { text: string }) {
  const router = useRouter()
  return (
    <Card title="連結已失效" text={text}>
      <button type="button" onClick={() => { invite.drop(); router.replace('/trips') }} className={mainButton}>回到帳本清單</button>
    </Card>
  )
}
