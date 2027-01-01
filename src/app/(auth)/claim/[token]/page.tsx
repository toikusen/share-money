import Link from 'next/link'
import { redirect } from 'next/navigation'
import { claimOfflineMemberAction } from '@/lib/actions/members'
import { BlockedInside } from '@/components/blocks/Blocking'
import { blockedInLink } from '@/lib/hidden'
import { SafeForm } from '@/components/SafeForm'
import { createClient } from '@/lib/supabase/server'
import { claimErrorMessage } from '@/lib/utils/offline-member'

type Peek = { trip_name: string; member_name: string; expense_count: number; current_name: string | null }

export default async function ClaimPage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>
  searchParams: Promise<{ error?: string }>
}) {
  const { token } = await params
  const { error: errorCode } = await searchParams
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect(`/login?next=${encodeURIComponent(`/claim/${token}`)}`)

  const { data } = await supabase.rpc('peek_member_claim', { p_token: token })
  const peek = (data as Peek[] | null)?.[0]
  // null = cannot be told, and then nobody goes on as if there was nobody
  const blocked = !!peek && await blockedInLink(token).catch((error: unknown) => { console.error('Failed to ask who is in there', error); return null })

  async function claim() {
    'use server'
    await claimOfflineMemberAction(token)
  }

  return (
    <main className="min-h-screen flex items-center justify-center bg-surface px-5">
      <div className="bg-white rounded-2xl shadow-card p-8 w-full max-w-sm text-center flex flex-col items-center gap-4">
        {!peek ? (
          <>
            <h1 className="text-xl font-bold text-ink">連結已失效</h1>
            <p className="text-sm text-ink-3">
              {errorCode ? claimErrorMessage(errorCode) : '這條專屬連結已經用過、過期或被重新產生，請向帳本建立者或管理者要新的連結。'}
            </p>
            <Link href="/trips" className="text-accent text-sm font-semibold hover:text-accent-deep transition-colors">
              返回我的帳本
            </Link>
          </>
        ) : blocked === null ? (
          <>
            <h1 className="text-xl font-bold text-ink">暫時讀不到帳本</h1>
            <p className="text-sm text-ink-2">請稍等一下再試一次，你還沒有加入。</p>
            <Link href={`/claim/${encodeURIComponent(token)}`} className="text-accent text-sm font-semibold">再試一次</Link>
          </>
        ) : peek.current_name ? (
          // Already a member: only the trip creator merges (0030), the RPC refuses.
          <>
            <h1 className="text-xl font-bold text-ink">請帳本建立者或管理者處理</h1>
            <p className="text-sm text-ink-2 leading-relaxed">
              你已經用「{peek.current_name}」的身分加入《{peek.trip_name}》了，不能自己用連結合併「{peek.member_name}」的帳目，因為其他人的金額可能會改變。請帳本建立者或管理者處理。
            </p>
            <Link href="/trips" className="text-accent text-sm font-semibold hover:text-accent-deep transition-colors">
              返回我的帳本
            </Link>
          </>
        ) : (
          <>
            <h1 className="text-xl font-bold text-ink">以成員身分加入</h1>
            <p className="text-sm text-ink-2 leading-relaxed">
              你將以「{peek.member_name}」的身分加入《{peek.trip_name}》，沿用 {peek.expense_count} 筆帳目。帳本裡會改顯示你帳號的名字。
            </p>
            {errorCode && (
              <p role="alert" className="w-full text-sm text-owe bg-owe/5 rounded-lg px-3 py-2">{claimErrorMessage(errorCode)}</p>
            )}
            {blocked && <BlockedInside />}
            <SafeForm action={claim} className="w-full">
              <button
                type="submit"
                className="w-full bg-accent text-white py-3 rounded-xl text-sm font-semibold hover:bg-accent-deep transition-colors"
              >
                確認
              </button>
            </SafeForm>
            <Link href="/trips" className="text-ink-3 text-sm hover:text-ink-2 transition-colors">取消</Link>
          </>
        )}
      </div>
    </main>
  )
}
