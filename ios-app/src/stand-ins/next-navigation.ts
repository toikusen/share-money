import { useSyncExternalStore } from 'react'
import { showLatest } from './app-update'

/** Where the app is, as the website would write it: /trips or /trips/<id>. */
export const currentPath = (): string => /^#(\/trips\/[\w-]+)$/.exec(window.location.hash)?.[1] ?? '/trips'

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
