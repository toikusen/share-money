import { createClient, getAuthUser } from '@/lib/supabase/server'
import { AvatarEditor } from '@/components/avatar/AvatarEditor'
import { BlockedPeople } from '@/components/blocks/Blocking'
import { loadBlocked } from '@/lib/hidden'
import { reportsFor } from '@/lib/reports'
import { waitingText } from '@/lib/utils/reports'
import { photoSrc } from '@/lib/avatars'
import { DisplayNameForm } from '@/components/settings/DisplayNameForm'
import { PaymentAccountForm } from '@/components/settings/PaymentAccountForm'
import { SignOutButton } from '@/components/settings/SignOutButton'
import { DeleteAccountButton } from '@/components/settings/DeleteAccountButton'
import { NotificationToggle } from '@/components/notifications/NotificationToggle'
import type { PaymentAccountInput } from '@/lib/utils/payment-account'
import type { Versions } from '@/lib/utils/setting'
import { redirect } from 'next/navigation'
import Link from 'next/link'

export default async function SettingsPage() {
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  const [{ data: profile, error }, { data: payment, error: paymentError }, { data: avatars, error: avatarError }, reports, blocked] = await Promise.all([
    // '*': the name and its version from the same moment; a database without 0036 has none
    supabase.from('profiles').select('*').eq('id', user.id).single(),
    supabase.rpc('my_payment_account'),
    supabase.rpc('get_my_avatar'),
    reportsFor(user.id),
    loadBlocked(),
  ])

  if (error) {
    console.error('Failed to load profile', error)
    throw new Error('無法載入個人設定')
  }

  if (paymentError) console.error('Failed to load my payment account', paymentError.code)
  const { account: paymentAccount = null, versions: paymentVersions } =
    (payment ?? {}) as { account?: PaymentAccountInput | null; versions?: Versions }

  // 讀不到照片就顯示文字頭像,其他設定照常可用
  if (avatarError) console.error('Failed to load my avatar', avatarError)
  const avatar = (avatars as { mode: string; google_url: string | null; version: string | null }[] | null)?.[0]
  const usesGoogle = avatar?.mode === 'google'

  const email = user.email ?? ''
  const initial = email.charAt(0).toUpperCase()

  return (
    <main className="max-w-lg mx-auto px-5 py-7">
      <div className="flex items-center gap-2.5 mb-6">
        <Link
          href="/trips"
          aria-label="返回帳本"
          className="p-2 -ml-2 rounded-lg text-ink-3 hover:text-ink-2 transition-colors"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </Link>
        <h1 className="text-base font-bold text-ink">設定</h1>
      </div>

      <div className="flex flex-col gap-5">
        {/* Display name */}
        <section>
          <p className="text-xs font-semibold text-ink-3 mb-2 px-1">顯示名稱</p>
          <div className="bg-white rounded-2xl shadow-card p-5">
            <DisplayNameForm userId={user.id} initialName={profile.display_name} versions={profile.setting_versions} />
          </div>
        </section>

        {/* Avatar */}
        <section>
          <p className="text-xs font-semibold text-ink-3 mb-2 px-1">大頭貼</p>
          <div className="bg-white rounded-2xl shadow-card p-5">
            <AvatarEditor
              id={user.id}
              name={profile.display_name}
              photo={avatar && avatar.mode !== 'text' ? photoSrc(user.id, avatar) : null}
              offerGoogle={!!avatar?.google_url && !usesGoogle}
            />
          </div>
        </section>

        {/* Payment account */}
        <section>
          <p className="text-xs font-semibold text-ink-3 mb-2 px-1">收款帳戶</p>
          <div className="bg-white rounded-2xl shadow-card p-5">
            {paymentError
              ? <p className="text-sm text-ink-2">現在讀不到收款帳戶，請稍後重新整理。</p>
              : <PaymentAccountForm userId={user.id} initial={paymentAccount} versions={paymentVersions} />}
          </div>
        </section>

        {/* Notifications */}
        <section>
          <p className="text-xs font-semibold text-ink-3 mb-2 px-1">通知</p>
          <div className="bg-white rounded-2xl shadow-card p-5">
            <NotificationToggle />
          </div>
        </section>

        <section>
          <p className="text-xs font-semibold text-ink-3 mb-2 px-1">已封鎖的人</p>
          <div className="bg-white rounded-2xl shadow-card p-5"><BlockedPeople people={blocked} /></div>
        </section>

        {reports !== undefined && (
          <section>
            <p className="text-xs font-semibold text-ink-3 mb-2 px-1">檢舉</p>
            <p className="bg-white rounded-2xl shadow-card p-5 text-base text-ink">{waitingText(reports)}</p>
          </section>
        )}

        {/* Account info */}
        <section>
          <p className="text-xs font-semibold text-ink-3 mb-2 px-1">登入帳號</p>
          <div className="bg-white rounded-2xl shadow-card p-4">
            <div className="flex items-center gap-3 mb-4">
              <div className="h-9 w-9 rounded-full bg-fill flex items-center justify-center text-sm font-semibold text-ink-2 shrink-0">
                {initial}
              </div>
              <span className="text-sm text-ink truncate">{email}</span>
            </div>
            <SignOutButton />
          </div>
        </section>

        {/* Danger zone */}
        <section>
          <p className="text-xs font-semibold text-ink-3 mb-2 px-1">危險區域</p>
          <div className="bg-white rounded-2xl shadow-card p-4">
            <DeleteAccountButton />
          </div>
        </section>

        <p className="flex flex-wrap justify-center gap-x-4 text-xs text-ink-3">
          {[['/contact', '聯絡我們'], ['/terms', '服務條款'], ['/privacy', '隱私政策']].map(([href, name]) => (
            <Link key={href} href={href} className="underline underline-offset-2 hover:text-ink-2">{name}</Link>
          ))}
        </p>
      </div>
    </main>
  )
}
