import Link from 'next/link'
import { redirect } from 'next/navigation'
import { joinTripAction, joinTripAsAction } from '@/lib/actions/members'
import { BlockedInside } from '@/components/blocks/Blocking'
import { blockedInLink } from '@/lib/hidden'
import { SafeForm } from '@/components/SafeForm'
import { createClient } from '@/lib/supabase/server'
import { joinView, peekOutcome, type JoinCandidate } from '@/lib/utils/join'

const first = (value?: string | string[]) => (Array.isArray(value) ? value[0] : value)

export default async function JoinPage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>
  searchParams: Promise<{ as?: string | string[]; error?: string | string[] }>
}) {
  const { token } = await params
  const query = await searchParams
  const as = first(query.as)
  const errorCode = first(query.error)
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  if (!user) {
    redirect(`/login?next=${encodeURIComponent(`/join/${token}`)}`)
  }

  const joinPath = `/join/${encodeURIComponent(token)}`
  const { data, error: peekError } = await supabase.rpc('peek_trip_invite', { p_invite_token: token })
  const peeked = peekOutcome(peekError)
  const blocked = peeked === 'ok' && await blockedInLink(token).catch((error: unknown) => { console.error('Failed to ask who is in there', error); return null })
  const outcome = blocked === null ? 'failed' : peeked
  if (outcome === 'invalid') redirect('/join/invalid')
  if (outcome === 'failed') {
    console.error('Failed to load invite', peekError)
    return (
      <Card>
        <Heading title="暫時讀不到帳本" text="請稍等一下再試一次，你還沒有加入。" />
        <Link href={joinPath} className={primaryClass}>再試一次</Link>
      </Card>
    )
  }

  const candidates = outcome === 'ok' ? (data as JoinCandidate[] | null) ?? [] : []
  const view = joinView(candidates, as, errorCode)

  // A member gets no candidates. Only when something needs explaining (went
  // back after joining, or joined in another tab) find out if that is why.
  if (view.kind === 'join' && view.notice && !view.canPick) {
    const { data: joined } = await supabase.from('trips').select('id').eq('invite_token', token).maybeSingle()
    if (joined) {
      return (
        <Card>
          <Heading title="你已經在這本帳本裡了" text="如果臨時成員的帳還沒接到你身上，請帳本建立者或管理者處理。" />
          <Link href={`/trips/${joined.id}`} className={primaryClass}>打開帳本</Link>
        </Card>
      )
    }
  }

  async function join() {
    'use server'
    const result = await joinTripAction(token)
    if (result?.error) redirect(`${joinPath}?as=new&error=JOIN_FAILED`)
  }

  if (view.kind === 'confirm') {
    const { offline_id: offlineId, member_name: name } = view.candidate
    const joinAs = async () => {
      'use server'
      await joinTripAsAction(token, offlineId)
    }
    return (
      <Card>
        <h1 className="text-2xl font-bold text-ink leading-snug break-words max-w-full">你是「{name}」嗎？</h1>
        <p className="text-lg text-ink-2 leading-relaxed break-words max-w-full">加入後，「{name}」的帳會算在你身上。</p>
        <p className="text-[15px] text-ink-3 leading-relaxed">帳本會改成顯示你帳號的名字，也會通知其他成員。選錯了，可以請帳本建立者或管理者解除。</p>
        {blocked && <BlockedInside />}
        <SafeForm action={joinAs} className="w-full">
          <button type="submit" className={`${primaryClass} break-words`}>對，我是「{name}」</button>
        </SafeForm>
        <Link href={joinPath} className={secondaryClass}>不是，回去重選</Link>
      </Card>
    )
  }

  if (view.kind === 'pick') {
    return (
      <Card>
        <Heading title="你是裡面的哪一位？" text="帳本裡已經有人幫這些人記帳。請選你自己。" />
        <Notice text={view.notice} />
        {blocked && <BlockedInside />}
        <ul className="w-full flex flex-col gap-2.5">
          {view.candidates.map(c => (
            <li key={c.offline_id}>
              <Link
                href={`${joinPath}?as=${c.offline_id}`}
                className="w-full min-h-[60px] flex items-center justify-between gap-3 rounded-xl border border-edge px-4 py-3 text-left hover:border-accent hover:bg-accent/5 transition-colors"
              >
                <span className="text-xl font-semibold text-ink break-words min-w-0">{c.member_name}</span>
                <span className="text-[15px] text-ink-3 shrink-0">{c.expense_count} 筆帳</span>
              </Link>
            </li>
          ))}
        </ul>
        <Link href={`${joinPath}?as=new`} className={secondaryClass}>都不是，我是新成員</Link>
      </Card>
    )
  }

  return (
    <Card>
      <div className="h-12 w-12 rounded-xl bg-accent flex items-center justify-center">
        <svg width="32" height="24" viewBox="0 0 22 16" fill="none" aria-hidden="true">
          <circle cx="7" cy="8" r="6" fill="white" fillOpacity="0.3"/>
          <circle cx="15" cy="8" r="6" fill="white"/>
          <line x1="15" y1="3.5" x2="15" y2="12.5" stroke="var(--color-accent)" strokeWidth="1.5" strokeLinecap="round"/>
          <path d="M17.5 5.5C17.5 4.5 16.5 4 15 4C13.5 4 12.5 4.7 12.5 6C12.5 7 13.5 7.5 15 8C16.5 8.5 17.5 9 17.5 10C17.5 11.3 16.5 12 15 12C13.5 12 12.5 11.5 12.5 10.5" stroke="var(--color-accent)" strokeWidth="1.5" strokeLinecap="round" fill="none"/>
        </svg>
      </div>
      <div>
        <h1 className="text-xl font-bold text-ink mb-1">加入帳本</h1>
        <p className="text-sm text-ink-3">點下方按鈕加入此帳本</p>
      </div>
      <Notice text={view.notice && `${view.notice}${view.canPick ? '' : '你可以用新成員的身分加入。'}`} />
      {blocked && <BlockedInside />}
      <SafeForm action={join} className="w-full">
        <button
          type="submit"
          className="w-full bg-accent text-white py-3 rounded-xl text-sm font-semibold hover:bg-accent-deep transition-colors"
        >
          確認加入
        </button>
      </SafeForm>
      {view.canPick ? (
        <Link href={joinPath} className={secondaryClass}>回去選名字</Link>
      ) : (
        <p className="text-xs text-ink-4 leading-relaxed">
          帳本裡已經有人幫你記帳（例如「媽媽」）？請向帳本建立者或管理者要你的專屬連結，帳目才會接到你身上。
        </p>
      )}
    </Card>
  )
}

const primaryClass =
  'w-full min-h-[56px] flex items-center justify-center bg-accent text-white px-4 py-3 rounded-xl text-lg font-semibold hover:bg-accent-deep transition-colors'
const secondaryClass =
  'w-full min-h-[56px] flex items-center justify-center rounded-xl px-4 py-3 text-lg font-medium text-ink-2 bg-fill hover:bg-edge transition-colors'

function Card({ children }: { children: React.ReactNode }) {
  return (
    <main className="min-h-screen flex items-center justify-center bg-surface px-5">
      <div className="bg-white rounded-2xl shadow-card p-8 w-full max-w-sm text-center flex flex-col items-center gap-4">
        {children}
      </div>
    </main>
  )
}

function Heading({ title, text }: { title: string; text: string }) {
  return (
    <div>
      <h1 className="text-2xl font-bold text-ink mb-2">{title}</h1>
      <p className="text-base text-ink-2 leading-relaxed">{text}</p>
    </div>
  )
}

function Notice({ text }: { text: string | null }) {
  return text ? (
    <p role="alert" className="w-full text-base text-owe bg-owe/5 rounded-lg px-3 py-2.5 leading-relaxed">{text}</p>
  ) : null
}
