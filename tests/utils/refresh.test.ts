import { afterEach, expect, it, vi } from 'vitest'
import { refreshIfReachable } from '@/lib/utils/refresh'

afterEach(() => vi.unstubAllGlobals())

it('refreshes once the server answers', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response()))
  const refresh = vi.fn()
  await refreshIfReachable(refresh)
  expect(refresh).toHaveBeenCalledTimes(1)
})

it('leaves the page and its message alone without a connection', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))
  const refresh = vi.fn()
  await refreshIfReachable(refresh)
  expect(refresh).not.toHaveBeenCalled()
})
