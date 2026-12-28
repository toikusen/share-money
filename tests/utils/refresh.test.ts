import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// The version is read once, when the module loads, as in a real build.
async function refreshWith(current: string, answer: () => Promise<Response>) {
  vi.resetModules()
  vi.stubEnv('NEXT_PUBLIC_APP_VERSION', current)
  vi.stubGlobal('fetch', vi.fn(answer))
  const { refreshInPlace } = await import('@/lib/utils/refresh')
  const refresh = vi.fn()
  await refreshInPlace(refresh)
  return refresh
}

beforeEach(() => vi.resetModules())
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

it('refreshes while the same version is being served', async () => {
  expect(await refreshWith('v1', async () => Response.json({ version: 'v1' }))).toHaveBeenCalledTimes(1)
})

it('leaves the page alone once a new version is out: the refresh would reload it', async () => {
  expect(await refreshWith('v1', async () => Response.json({ version: 'v2' }))).not.toHaveBeenCalled()
})

it('leaves the page alone when the version cannot be read', async () => {
  expect(await refreshWith('v1', async () => new Response('Not found', { status: 404 }))).not.toHaveBeenCalled()
})

it('leaves the page and its message alone without a connection', async () => {
  const offline = async () => { throw new TypeError('Failed to fetch') }
  expect(await refreshWith('v1', offline)).not.toHaveBeenCalled()
  expect(await refreshWith('', offline)).not.toHaveBeenCalled()
})

it('refreshes in development, where there is no version', async () => {
  expect(await refreshWith('', async () => Response.json({ version: null }))).toHaveBeenCalledTimes(1)
})
