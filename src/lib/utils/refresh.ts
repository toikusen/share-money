import { appUpdate } from '@/lib/app-update'

/**
 * Refreshes the page data only when that cannot reload the page. Without a
 * connection, or once a new version is deployed, router.refresh() falls back to
 * loading the whole page: whatever was being typed is lost, and an error
 * message gives way to the browser's offline page. Use this for every refresh
 * the user did not just ask for by saving something. Pass a plain
 * router.refresh: inside the dialog's own transition it would look busy again.
 */
export async function refreshInPlace(refresh: () => void): Promise<void> {
  if (await appUpdate.check() === 'same') refresh()
}
