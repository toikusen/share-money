import type { createPageRefresh } from '@/lib/utils/refresh'

/** Somebody asks for it: a page that is owed already is not left to the next try, which may be a minute away. */
export async function readNow(refresh: Pick<ReturnType<typeof createPageRefresh>, 'retry' | 'request'>, show: () => void): Promise<void> {
  if (await refresh.retry() === null) await refresh.request(show)
}
