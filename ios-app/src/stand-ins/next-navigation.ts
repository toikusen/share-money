import { useSyncExternalStore } from 'react'
import { isInApp, parentOf } from '@app/routes'
import { showLatest } from './app-update'

/** Where the app is, as the website would write it (routes.ts). */
export const currentPath = (): string => {
  const path = window.location.hash.slice(1)
  return isInApp(path) ? path : '/trips'
}

function subscribe(listener: () => void) {
  window.addEventListener('hashchange', listener)
  return () => window.removeEventListener('hashchange', listener)
}
export const usePathname = (): string => useSyncExternalStore(subscribe, currentPath)

const router = {
  refresh: showLatest,
  push: (path: string) => { window.location.hash = path },
  replace: (path: string) => window.location.replace(`#${path}`),
  back: () => window.history.back(),
}
/** Opened by a notice there may be nothing to go back to. */
export function leave(path: string) {
  if (window.history.length > 1 && window.history.state !== 'first') router.back()
  else router.replace(parentOf(path))
}
export const useRouter = () => router
