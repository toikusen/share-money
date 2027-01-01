import { useEffect, useSyncExternalStore } from 'react'
import { native, type Bar } from './native'

const heading = (dialog: Element) => document.getElementById(dialog.getAttribute('aria-labelledby') ?? '')?.textContent ?? ''

/** The window on top, as text, so that React only hears about real changes. */
function topWindow(): string {
  const dialog = [...document.querySelectorAll('[role="dialog"]')].at(-1)
  if (!dialog) return ''
  return JSON.stringify([heading(dialog), dialog.hasAttribute('data-no-close') ? '' : dialog.tagName === 'FORM' ? '取消' : '關閉'])
}
function watchWindows(changed: () => void) {
  const observer = new MutationObserver(changed)
  observer.observe(document.body, { childList: true, subtree: true })
  return () => observer.disconnect()
}

/**
 * The native bar at the top. The website's windows are pages here: their title
 * goes into the bar, and its left button presses their own 取消, or Escape.
 */
export function Shell({ title, back }: { title: string; back: (() => void) | null }) {
  const open = useSyncExternalStore(watchWindows, topWindow)

  useEffect(() => {
    const [windowTitle, close] = open ? JSON.parse(open) as string[] : []
    const bar: Bar = open
      ? { title: windowTitle, left: close, arrow: false, swipe: false }
      : { title, left: back ? '帳本' : '', arrow: true, swipe: !!back }
    void native.setBar(bar)
  }, [open, title, back])

  useEffect(() => {
    const listening = native.addListener('left', () => {
      if (!topWindow()) { back?.(); return }
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      const dialog = [...document.querySelectorAll('[role="dialog"]')].at(-1)
      // Its own button, hidden with its title by app.css; not every window listens for Escape.
      const close = [...dialog?.querySelectorAll<HTMLButtonElement>(':scope > :first-child button') ?? []].find(button => /^(取消|關閉)$/.test(button.textContent ?? ''))
      if (close) close.click()
      else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    return () => { void listening.then(handle => handle.remove()) }
  }, [back])

  useEffect(() => {
    // Amounts get the keys with digits. Before the field has the focus, or iOS shows the other keyboard.
    const digits = ({ target }: Event) => { if (target instanceof HTMLInputElement && target.type === 'number') target.inputMode = 'decimal' }
    document.addEventListener('touchstart', digits, { capture: true, passive: true })
    return () => document.removeEventListener('touchstart', digits, { capture: true })
  }, [])

  return null
}
