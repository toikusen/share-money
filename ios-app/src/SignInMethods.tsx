import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { native, type Phone } from './native'
import { appleState, link, PROVIDER, waysToSignIn, type Provider } from './sign-in'

const PROVIDERS: Provider[] = ['apple', 'google']

/** With what this account can be signed in to, and linking another way. */
export function SignInMethods() {
  /** undefined: not read yet. null: could not be read */
  const [ways, setWays] = useState<string[] | null>()
  const [phone, setPhone] = useState<Pick<Phone, 'google' | 'apple'>>({ google: false, apple: false })
  const [busy, setBusy] = useState<Provider | null>(null)
  const [trouble, setTrouble] = useState<string | null>(null)
  const { unsaved } = useSyncExternalStore(appleState.subscribe, appleState.get)
  const read = useCallback(() => waysToSignIn().then(setWays), [])
  useEffect(() => { void read(); native.phone().then(setPhone, () => {}) }, [read])

  async function add(provider: Provider) {
    setBusy(provider)
    setTrouble(null)
    const { text } = await link(provider)
    // Whatever was said: what Auth knows is what counts
    await read()
    setTrouble(text)
    setBusy(null)
  }

  return (
    <div className="mb-4 flex flex-col gap-2">
      {ways === undefined && <p className="text-base text-ink-3">讀取登入方式…</p>}
      {ways === null && (
        <p className="flex items-center justify-between gap-3 text-base text-ink-2">
          現在讀不到登入方式。
          <button type="button" onClick={() => { setWays(undefined); void read() }} className="min-h-11 shrink-0 font-semibold text-accent-deep">再讀一次</button>
        </p>
      )}
      {ways && (
        <ul aria-label="登入方式">
          {PROVIDERS.filter(provider => ways.includes(provider) || phone[provider]).map(provider => (
            <li key={provider} className="flex min-h-11 items-center justify-between gap-3 text-base">
              {PROVIDER[provider]}
              {ways.includes(provider)
                ? <span className="text-ink-3">已連結</span>
                : <button type="button" disabled={busy !== null} onClick={() => void add(provider)} aria-label={`連結 ${PROVIDER[provider]}`} className="min-h-11 font-semibold text-accent-deep disabled:opacity-50">{busy === provider ? '連結中…' : '連結'}</button>}
            </li>
          ))}
          {ways.includes('email') && <li className="flex min-h-11 items-center justify-between gap-3 text-base">信箱和密碼<span className="text-ink-3">已連結</span></li>}
        </ul>
      )}
      {trouble && <p role="alert" className="rounded-xl bg-owe/5 px-3.5 py-3 text-base text-pretty">{trouble}</p>}
      {unsaved && <p role="status" className="text-base text-ink-2 text-pretty">Apple 登入的資料還沒有存好，刪除帳號時會沒辦法自動解除 Apple 的授權。請登出，再用 Apple 登入一次。</p>}
    </div>
  )
}
