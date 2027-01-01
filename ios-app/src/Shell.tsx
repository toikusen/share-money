import { useEffect, useSyncExternalStore } from 'react'
import { native, type Bar } from './native'

/** The website's windows: most are boxes of its own, some the browser's */
export const OPEN_WINDOW = '[role="dialog"], dialog[open]'
const windowOnTop = () => [...document.querySelectorAll(OPEN_WINDOW)].at(-1)
/** Its own 取消 or 關閉; cannot be pressed while it is saving. In ours it is hidden with the title by app.css. */
const closeButton = (dialog: Element) =>
  [...dialog.querySelectorAll<HTMLButtonElement>(dialog.tagName === 'DIALOG' ? 'button' : ':scope > :first-child button')].find(button => /^(取消|關閉)$/.test(button.textContent ?? ''))

/** Empty when the sheet shows it itself: those are long and would be cut off. Without an aside like 臨時成員. */
function heading(dialog: Element): string {
  const title = document.getElementById(dialog.getAttribute('aria-labelledby') ?? '')
  if (!title || (dialog.tagName === 'DIALOG' && dialog.hasAttribute('data-own-title'))) return ''
  return [...title.childNodes].filter(node => !(node instanceof Element && node.hasAttribute('data-aside'))).map(node => node.textContent).join('')
}

/** The window on top, as text, so that React only hears about real changes. */
function topWindow(): string {
  const dialog = windowOnTop()
  if (!dialog) return ''
  return JSON.stringify([heading(dialog), dialog.hasAttribute('data-no-close') ? '' : dialog.tagName === 'DIALOG' ? closeButton(dialog)?.textContent ?? '關閉' : dialog.tagName === 'FORM' ? '取消' : '關閉'])
}
function watchWindows(changed: () => void) {
  const observer = new MutationObserver(changed)
  observer.observe(document.body, { childList: true, subtree: true, attributeFilter: ['open'] })
  return () => observer.disconnect()
}

/** The window that covers the page now: what has to be seen and pressed belongs inside it. */
export const useWindowOnTop = () => useSyncExternalStore(watchWindows, windowOnTop)

/**
 * The native bar at the top. The website's windows are pages here: their title
 * goes into the bar, and its left button presses their own 取消, or Escape.
 * `pull`: the page may be pulled down, as long as no window covers it.
 */
export function Shell({ title, back, pull }: { title: string; back: (() => void) | null; pull: boolean }) {
  const open = useSyncExternalStore(watchWindows, topWindow)

  useEffect(() => {
    const [windowTitle, close] = open ? JSON.parse(open) as string[] : []
    const bar: Bar = open
      ? { title: windowTitle, left: close, arrow: false, swipe: false, pull: false }
      : { title, left: back ? '帳本' : '', arrow: true, swipe: !!back, pull }
    void native.setBar(bar)
  }, [open, title, back, pull])

  useEffect(() => {
    const listening = native.addListener('left', () => {
      if (!topWindow()) { back?.(); return }
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      const dialog = windowOnTop()
      const close = dialog && closeButton(dialog)
      // Not every window listens for Escape.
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
