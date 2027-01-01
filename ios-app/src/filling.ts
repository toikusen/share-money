import { isWriting } from '@/lib/write'
import { OPEN_WINDOW } from './Shell'

/** Forms on the page that somebody has put something into, or pressed something in */
const touched = new Set<HTMLFormElement>()

function note(event: Event) {
  const target = event.target instanceof Element ? event.target : null
  const form = target?.closest('form')
  if (form && (event.type !== 'click' || target?.closest('button'))) touched.add(form)
}

/** Most of what is filled in is a window here, but not all: a new ledger, the settings of one, the name. */
export function watchFilling() {
  const events = ['input', 'change', 'click']
  events.forEach(type => document.addEventListener(type, note, true))
  return () => events.forEach(type => document.removeEventListener(type, note, true))
}

/**
 * Also while an answer is awaited: a button outside of any form was pressed (加入, 刪除帳號), and its outcome would not be seen.
 * `justIn`: they came in this moment, so what is being saved is the app's own (the token of the phone, what Apple gave).
 */
export function isFilling(justIn = false): boolean {
  for (const form of touched) if (!form.isConnected) touched.delete(form)
  return (!justIn && isWriting()) || touched.size > 0 || document.querySelector(`${OPEN_WINDOW}, input:focus, textarea:focus, select:focus`) !== null
}
