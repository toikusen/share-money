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

export function isFilling(): boolean {
  for (const form of touched) if (!form.isConnected) touched.delete(form)
  return touched.size > 0 || document.querySelector(`${OPEN_WINDOW}, input:focus, textarea:focus, select:focus`) !== null
}
