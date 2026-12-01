import Link from 'next/link'
import { redirect } from 'next/navigation'
import { claimOfflineMemberAction } from '@/lib/actions/members'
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
              {errorCode ? claimErrorMessage(errorCode) : '這條專屬連結已經用過、過期或被重新產生，請向帳本建立者要新的連結。'}
            </p>
            <Link href="/trips" className="text-accent text-sm font-semibold hover:text-accent-deep transition-colors">
              返回我的帳本
            </Link>
          </>
        ) : (
          <>
            <h1 className="text-xl font-bold text-ink">{peek.current_name ? '合併成員帳目' : '以成員身分加入'}</h1>
            <p className="text-sm text-ink-2 leading-relaxed">
              {peek.current_name ? (
                <>你目前在《{peek.trip_name}》是「{peek.current_name}」。確認後，「{peek.member_name}」的 {peek.expense_count} 筆帳目會合併到你身上，結算金額會改變。</>
              ) : (
                <>你將以「{peek.member_name}」的身分加入《{peek.trip_name}》，沿用 {peek.expense_count} 筆帳目。帳本裡會改顯示你帳號的名字。</>
              )}
            </p>
            {errorCode && (
              <p role="alert" className="w-full text-sm text-owe bg-owe/5 rounded-lg px-3 py-2">{claimErrorMessage(errorCode)}</p>
            )}
            <form action={claim} className="w-full">
              <button
                type="submit"
                className="w-full bg-accent text-white py-3 rounded-xl text-sm font-semibold hover:bg-accent-deep transition-colors"
              >
                {peek.current_name ? '確認合併' : '確認'}
              </button>
            </form>
            <Link href="/trips" className="text-ink-3 text-sm hover:text-ink-2 transition-colors">取消</Link>
          </>
        )}
      </div>
    </main>
  )
}
