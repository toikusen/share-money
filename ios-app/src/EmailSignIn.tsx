import { useState } from 'react'
import { signInWith } from './sign-in'

const field = 'min-h-12 w-full rounded-xl border border-edge bg-white px-3.5'
type Props = {
  onTrouble: (text: string | null) => void
  note: string
  /** Already filled in */
  known?: string
}

/** For accounts that have a password. There is no signing up with one. */
export function EmailSignIn({ onTrouble, note, known = '' }: Props) {
  const [email, setEmail] = useState(known)
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    setBusy(true)
    onTrouble(null)
    onTrouble(await signInWith('/token?grant_type=password', { email: email.trim(), password }))
    setBusy(false)
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-2.5">
      <p className="text-sm font-semibold text-ink-3">{note}</p>
      <input aria-label="信箱" type="email" autoCapitalize="none" autoComplete="username" required placeholder="信箱" value={email} onChange={e => setEmail(e.target.value)} className={field} />
      <input aria-label="密碼" type="password" autoComplete="current-password" required placeholder="密碼" value={password} onChange={e => setPassword(e.target.value)} className={field} />
      <button type="submit" disabled={busy} className="min-h-12 rounded-xl bg-accent text-base font-semibold text-white disabled:opacity-50">{busy ? '登入中…' : '登入'}</button>
    </form>
  )
}
