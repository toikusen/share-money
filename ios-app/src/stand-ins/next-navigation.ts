import { useSyncExternalStore } from 'react'
import { isInApp } from '@app/routes'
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
export const useRouter = () => router
