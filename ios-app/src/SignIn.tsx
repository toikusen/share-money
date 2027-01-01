import { useEffect, useState, type ComponentType } from 'react'
import { askAuth, session } from './boot'
import { deletion } from './deletion'
import { native } from './native'
import { TrialSignIn } from './TrialSignIn'

const FAILED = '沒有登入成功，請稍後再試一次。'

/** Resolves to what went wrong, or null. */
export async function signInWith(path: string, body: object): Promise<string | null> {
  if (navigator.onLine === false) return '現在沒有網路，連上後再試一次。'
  try {
    const response = await askAuth(path, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) })
    if (!response.ok) return response.status === 400 ? '登入資料不正確，請再試一次。' : FAILED
    await session.begin(await response.json())
    return null
  } catch {
    return FAILED
  }
}

const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')

async function withGoogle(): Promise<string | null> {
  // Google puts the hash into the token, and Auth compares it with the number itself:
  // a token stolen from another sign-in does not fit.
  const nonce = hex(crypto.getRandomValues(new Uint8Array(32)))
  const hash = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(nonce))))
  let idToken: string
  try { idToken = (await native.signInWithGoogle({ nonce: hash })).idToken } catch (error) {
    return (error as { code?: string }).code === 'CANCELLED' ? null : FAILED
  }
  return signInWith('/token?grant_type=id_token', { provider: 'google', id_token: idToken, nonce })
}

/** Only in the trial: gone from the released app together with everything it imports. */
const Trial: ComponentType<{ onTrouble: (text: string | null) => void }> | null = __TRIAL__ ? TrialSignIn : null

/** After an account was deleted here, or may have been: signing in with it would make a new, empty one. */
const AFTER_DELETING = {
  done: ['帳號已經刪除', '再用同一個帳號登入，會建立新的空帳號。'],
  sent: ['帳號可能已經刪除', '刪除時沒有收到回應。如果已經刪除，再用同一個帳號登入會建立新的空帳號。'],
}

/** `again`: the login ended by itself, and what was being typed is still underneath. */
export function SignIn({ again }: { again: boolean }) {
  const [trouble, setTrouble] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [gone] = useState(deletion.get)
  const [title, text] = gone ? AFTER_DELETING[gone]
    : again ? ['登入已經失效', '請用同一個帳號重新登入。剛才填的內容還在，登入後會回到原來的畫面。'] : ['一起花的錢，算得清楚', '登入後就能看帳本、記一筆。']
  const [google, setGoogle] = useState<boolean | null>(null)
  useEffect(() => { native.phone().then(phone => setGoogle(phone.google), () => setGoogle(false)) }, [])

  async function go() {
    setBusy(true)
    setTrouble(null)
    setTrouble(await withGoogle())
    setBusy(false)
  }

  return (
    <div className="fixed inset-0 z-[60]">
      <section role="dialog" aria-modal={again} aria-labelledby="sign-in" data-no-close data-own-title className="flex flex-col gap-4 overflow-y-auto">
        <h1 id="sign-in" className="sr-only">{again ? '重新登入' : 'ShareMoney'}</h1>
        <div className="pt-[8vh] pb-4 text-center">
          <p className="text-2xl font-bold">{title}</p>
          <p className="mt-2 text-[1.0625rem] text-ink-2 text-pretty">{text}</p>
        </div>
        {trouble && <p role="alert" className="rounded-xl bg-owe/5 px-3.5 py-3 text-base text-pretty">{trouble}</p>}
        {Trial && <Trial onTrouble={setTrouble} />}
        <button type="button" onClick={go} disabled={busy || !google}
          className="min-h-12 w-full rounded-xl border border-edge bg-white text-base font-semibold disabled:opacity-50">
          {busy ? '登入中…' : '使用 Google 登入'}
        </button>
        {google === false && <p className="text-center text-sm text-ink-3">Google 登入還沒有設定好。</p>}
      </section>
    </div>
  )
}
