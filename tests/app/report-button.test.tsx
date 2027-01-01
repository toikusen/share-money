import type { ReactElement, ReactNode } from 'react'
import { renderToStaticMarkup as html } from 'react-dom/server'
import { beforeEach, expect, it, vi } from 'vitest'

// There is no page to press on here: the button is called as a function, with its state in `state`
const { state, run, write } = vi.hoisted(() => ({ state: { step: 'asking' }, run: vi.fn(), write: vi.fn() }))
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (first: unknown) => (first === 'closed' ? [state.step, (next: string) => { state.step = next }] : ['q1', () => {}]),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({}) }))
vi.mock('@/lib/use-write', () => ({ useRefreshNow: () => () => {}, useWrite: () => ({ run, busy: false, trouble: null, setTrouble: () => {} }) }))
vi.mock('@/lib/write', () => ({ write }))

import PrivacyPage from '@/app/(public)/privacy/page'
import { ReportButton } from '@/components/reports/ReportButton'
import { asSeenNow } from '@/components/trips/TripMembers'

const onSent = vi.fn()
const shown = () => ReportButton({ kind: 'expense', tripId: 't', targetId: 'e', label: '檢舉這筆費用', onSent })
type Element = ReactElement<{ children?: ReactNode; onClick?: () => void }>
function find(node: ReactNode, text: string): Element | null {
  if (Array.isArray(node)) return node.map(child => find(child, text)).find(Boolean) ?? null
  const { type, props } = (node ?? {}) as Element
  if (!props) return null
  return type === 'button' && props.children === text ? node as Element : find(props.children, text)
}
beforeEach(() => { state.step = 'asking'; run.mockReset(); write.mockReset(); onSent.mockReset() })

it('says before sending that it is hidden from me, what the notices do, and where to take it back', () => {
  expect(html(shown())).toMatch(/送出後，這項會對你收起來，金額不變.*通知，都不會顯示名字和內容.*「設定」/)
})
it('once it is sent the page is read again, and only then it says so', () => {
  find(shown(), '送出檢舉')!.props.onClick!()
  const [send, apply, refresh = true] = run.mock.calls[0]
  expect(refresh).toBe(true)
  send()
  expect(write.mock.calls).toEqual([['sendReport', 'q1', 'expense', 't', 'e']])
  expect([state.step, onSent.mock.calls.length]).toEqual(['asking', 0])
  apply()
  expect(onSent).toHaveBeenCalledTimes(1)
  expect(html(shown())).toMatch(/已收到檢舉，也對你收起來了/)
})
it('a dialog that stays open shows the name as it is by now; who is gone keeps the one it had', () => {
  const opened = { id: 'u', display_name: '難聽', is_manager: true }
  const now = [{ id: 'u', display_name: '已檢舉的成員 u', hidden: true }]
  expect(asSeenNow(now, opened)).toEqual({ id: 'u', display_name: '已檢舉的成員 u', hidden: true, is_manager: true })
  expect(asSeenNow([], opened)).toEqual(opened)
})
it('the privacy policy says what is kept about blocking and reporting, and what it does to the notices', () => {
  expect(html(<PrivacyPage />)).toMatch(/對檢舉的人收起來.*你封鎖了誰、什麼時候封鎖.*解除封鎖或刪除你的帳號.*通知就不會顯示名字和內容/)
})
