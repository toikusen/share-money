import { useEffect, useState, useSyncExternalStore } from 'react'
import { BlockedPeople } from '@/components/blocks/Blocking'
import { DeleteAccountButton } from '@/components/settings/DeleteAccountButton'
import { DisplayNameForm } from '@/components/settings/DisplayNameForm'
import type { AppSettings } from '@/lib/app-ledger'
import { waitingText } from '@/lib/utils/reports'
import { write } from '@/lib/write'
import { device, session } from './boot'
import { deletion, forgetWhatWasTyped } from './deletion'
import { invite } from './invite'
import { native, type Permission } from './native'
import { isUnnamed } from './people'
import { appleState, forgetApple } from './sign-in'
import { SignInMethods } from './SignInMethods'
import { SiteLinks } from './SiteLinks'

const buttonClass = 'min-h-12 w-full rounded-xl text-base font-semibold text-accent-deep disabled:opacity-50'

function usePermission() {
  const notices = useSyncExternalStore(device.subscribe, device.getState)
  const [permission, setPermission] = useState<Permission | null>(null)
  useEffect(() => { native.noticePermission().then(({ state }) => setPermission(state), () => {}) }, [notices])

  async function allow() {
    const { state } = await native.askForNotices()
    setPermission(state)
    const login = session.id()
    if (state === 'granted' && login) void device.start(login)
  }
  return { notices, permission, allow }
}

/** On the list as long as nobody was asked: in the settings alone hardly anybody would find it. */
export function AskForNotices() {
  const { permission, allow } = usePermission()
  return permission === 'prompt' && <button type="button" onClick={allow} className={`mb-4 bg-white shadow-card ${buttonClass}`}>開啟通知</button>
}

/** Not in the trial: it is not allowed to get notices, so they could never be switched on. */
function Notices() {
  const { notices, permission, allow } = usePermission()
  return (
    <Part title="通知">
      {permission === 'prompt' && <button type="button" onClick={allow} className={`bg-fill ${buttonClass}`}>開啟通知</button>}
      {permission === 'denied' && <p className="text-base text-ink-2 text-pretty">通知已關閉，可以到 iPhone 的「設定」打開。</p>}
      {permission === 'granted' && (
        <p role="status" className="text-base text-ink-2 text-pretty">
          {notices === 'on' ? '通知已開啟' : notices === 'refused' ? '這支手機的通知沒有設定好，請登出後重新登入。' : '通知還沒有設定好，會自動再試。'}
        </p>
      )}
    </Part>
  )
}

function Part({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section aria-label={title}>
      <h2 className="mb-2 px-1 text-base font-semibold text-ink-2">{title}</h2>
      <div className="rounded-2xl bg-white p-5 shadow-card">{children}</div>
    </section>
  )
}

/** Right before it is sent, the phone remembers that it was (site-fetch.ts): without an answer nobody can sign in to find out. */
async function deleteAccount(evenIfAppleStays: boolean) {
  const before = deletion.get()
  const reply = await (evenIfAppleStays ? write('deleteAccount', true) : write('deleteAccount'))
  if (!('error' in reply) || ('unsure' in reply && reply.unsure) || before) return reply
  // Not sent, or refused
  deletion.set(null)
  const access = 'access' in reply ? reply.access : null
  if (access === 'login') return { error: '登入已經失效，帳號沒有刪除。請重新登入後再刪除。' }
  return access === 'unknown' ? { error: '現在連不上，帳號沒有刪除。請稍後再試一次。' } : reply
}
/** `mine`: whose account it was. By the time of the answer somebody else may have signed in. */
function deleted(mine: string | null, appleLeft: boolean) {
  void forgetApple(mine)
  if (session.id() && session.getState().user !== mine) return
  forgetWhatWasTyped()
  deletion.set(appleLeft ? 'appleLeft' : 'done')
  void session.signOut()
}

export function Settings({ data }: { data: AppSettings }) {
  const [leaving, setLeaving] = useState(false)
  const [mine] = useState(() => session.getState().user)
  const { naming } = useSyncExternalStore(appleState.subscribe, appleState.get)
  const main = 'mx-auto flex max-w-lg flex-col gap-6 px-[20px] pt-4 pb-[max(2rem,env(safe-area-inset-bottom))]'
  const signOut = <button type="button" disabled={leaving} onClick={() => { setLeaving(true); invite.drop(); void session.signOut() }} className={`bg-fill ${buttonClass}`}>{leaving ? '登出中…' : '登出'}</button>
  // The name is gone already, only the login is left.
  if (data.deleted) return (
    <main className={main}>
      <Part title="帳號還沒有刪除完">
        <p className="mb-4 text-base leading-relaxed text-ink-2 text-pretty">你的名字已經從帳本裡移除，但登入資訊還在。請再刪除一次。</p>
        <DeleteAccountButton send={deleteAccount} onDone={left => deleted(mine, left)} />
      </Part>
      {signOut}
      <SiteLinks pages={['contact']} />
    </main>
  )
  return (
    <main className={main}>
      <Part title="顯示名稱">
        {isUnnamed(data.me, data.name) && naming ? <p className="text-base text-ink-3">讀取名稱…</p> : <>
          {isUnnamed(data.me, data.name) && <p className="mb-3 text-base text-ink-2 text-pretty">還沒有名稱，請改成朋友認得的名字。</p>}
          <DisplayNameForm userId={data.me} initialName={data.name} versions={data.versions} />
        </>}
      </Part>
      {!__TRIAL__ && <Notices />}
      <Part title="已封鎖的人"><BlockedPeople people={data.blocked} /></Part>
      {data.reports !== undefined && <Part title="檢舉"><p className="text-base">{waitingText(data.reports)}</p></Part>}
      <Part title="登入帳號">
        <p className="mb-4 text-base wrap-anywhere">{data.email}</p>
        <SignInMethods />
        {signOut}
      </Part>
      <Part title="刪除帳號"><DeleteAccountButton send={deleteAccount} onDone={left => deleted(mine, left)} /></Part>
      <SiteLinks pages={['contact', 'terms', 'privacy']} />
    </main>
  )
}
