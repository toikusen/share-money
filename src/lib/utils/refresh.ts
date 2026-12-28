/**
 * Refreshes the page data only when the server can be reached. Without a
 * connection router.refresh() falls back to loading the whole page, which
 * would replace an error message with the browser's offline page. Pass a plain
 * router.refresh: inside the dialog's own transition it would look busy again.
 */
export async function refreshIfReachable(refresh: () => void): Promise<void> {
  try {
    await fetch('/manifest.webmanifest', { method: 'HEAD', cache: 'no-store' })
  } catch {
    return
  }
  refresh()
}
