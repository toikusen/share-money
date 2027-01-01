import { useEffect, useState, type ComponentType } from 'react'
import { REMOVE_FROM_APPLE } from '@/lib/utils/apple-left'
import { deletion } from './deletion'
import { EmailSignIn } from './EmailSignIn'
import { native, type Phone } from './native'
import { signInWithProvider, stoppedUsingApple, type Provider } from './sign-in'
import { SiteLinks } from './SiteLinks'
import { TrialSignIn } from './TrialSignIn'

/** Only in the trial: gone from the released app together with everything it imports. */
const Trial: ComponentType<{ onTrouble: (text: string | null) => void }> | null = __TRIAL__ ? TrialSignIn : null

/** After an account was deleted here, or may have been: signing in with it would make a new, empty one. */
const AFTER_DELETING = {
  done: ['帳號已經刪除', '再用同一個帳號登入，會建立新的空帳號。'],
  appleLeft: ['帳號已經刪除', `Apple 那邊還留著授權，要請你自己移除：${REMOVE_FROM_APPLE}`],
  sent: ['帳號可能已經刪除', '刪除時沒有收到回應。如果已經刪除，再用同一個帳號登入會建立新的空帳號。'],
}

const provider = 'min-h-12 w-full rounded-xl border text-base font-semibold disabled:opacity-50'

/** `again`: the login ended by itself, and what was being typed is still underneath. `invited`: an invite link waits for somebody to sign in. */
export function SignIn({ again, invited }: { again: boolean; invited: boolean }) {
  const [trouble, setTrouble] = useState<string | null>(null)
  const [busy, setBusy] = useState<Provider | null>(null)
  const [gone] = useState(deletion.get)
  const [stopped] = useState(stoppedUsingApple)
  const [title, text] = gone ? AFTER_DELETING[gone]
    : stopped ? ['已經登出', '你在 iPhone 的「設定」停用了 Apple 登入。帳號和帳本都還在，再登入一次就看得到。']
    : again ? ['登入已經失效', '請用同一個帳號重新登入。剛才填的內容還在，登入後會回到原來的畫面。'] : ['一起花的錢，算得清楚', '登入後就能看帳本、記一筆。']
  const [phone, setPhone] = useState<Pick<Phone, 'google' | 'apple'> | null>(null)
  const [email, setEmail] = useState(false)
  useEffect(() => { native.phone().then(setPhone, () => setPhone({ google: false, apple: false })) }, [])

  async function go(provider: Provider) {
    setBusy(provider)
    setTrouble(null)
    setTrouble(await signInWithProvider(provider))
    setBusy(null)
  }

  return (
    <div className="fixed inset-0 z-[60]">
      <section role="dialog" aria-modal={again} aria-labelledby="sign-in" data-no-close data-own-title className="flex flex-col gap-4 overflow-y-auto">
        <h1 id="sign-in" className="sr-only">{again ? '重新登入' : 'ShareMoney'}</h1>
        <div className="pt-[8vh] pb-4 text-center">
          <p className="text-2xl font-bold">{title}</p>
          <p className="mt-2 text-[1.0625rem] text-ink-2 text-pretty">{text}</p>
          <p role="status" className="text-[1.0625rem] font-semibold text-pretty">{invited && <span className="mt-2 block">登入後會打開邀請</span>}</p>
        </div>
        {trouble && <p role="alert" className="rounded-xl bg-owe/5 px-3.5 py-3 text-base text-pretty">{trouble}</p>}
        {Trial && <Trial onTrouble={setTrouble} />}
        {phone?.apple && (
          <button type="button" onClick={() => void go('apple')} disabled={busy !== null} className={`${provider} border-ink bg-ink text-surface`}>
            {/* Apple's own mark, in the font of the iPhone */}
            {busy === 'apple' ? '登入中…' : <><span aria-hidden="true" className="mr-1.5">{'\uF8FF'}</span>使用 Apple 登入</>}
          </button>
        )}
        <button type="button" onClick={() => void go('google')} disabled={busy !== null || !phone?.google} className={`${provider} border-edge bg-white`}>
          {busy === 'google' ? '登入中…' : '使用 Google 登入'}
        </button>
        {phone?.google === false && <p className="text-center text-sm text-ink-3">Google 登入還沒有設定好。</p>}
        {phone?.apple && <p className="text-center text-sm text-ink-3 text-pretty">以前用 Google 登入過的話，請選 Google，帳本才會在。之後可以到「設定」連結 Apple。</p>}
        {!Trial && (email
          ? <EmailSignIn onTrouble={setTrouble} note="已經有信箱帳號的人可以用密碼登入。新帳號請用 Apple 或 Google。" />
          : <button type="button" onClick={() => setEmail(true)} className="min-h-11 text-base text-accent-deep">用信箱登入</button>)}
        <div className="mt-auto pt-6">
          <p className="text-center text-sm text-ink-3 text-pretty">登入即表示同意服務條款，包括不可以放不當的內容。</p>
          <SiteLinks pages={['terms', 'privacy', 'contact']} />
        </div>
      </section>
    </div>
  )
}
