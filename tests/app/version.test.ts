import { afterEach, beforeEach, expect, it, vi } from 'vitest'

beforeEach(() => vi.resetModules())
afterEach(() => vi.unstubAllEnvs())

async function configFor(nodeEnv: string) {
  vi.resetModules()
  vi.stubEnv('NODE_ENV', nodeEnv)
  return (await import('../../next.config')).default.env?.NEXT_PUBLIC_APP_VERSION
}

it('gives every production build its own version, shared by its worker processes', async () => {
  vi.stubEnv('NEXT_PUBLIC_APP_VERSION', '')
  const first = await configFor('production')
  expect(first).toMatch(/^[\w.-]{1,64}$/)
  // A worker inherits process.env and reads the file again.
  expect(await configFor('production')).toBe(first)
  vi.stubEnv('NEXT_PUBLIC_APP_VERSION', '')
  expect(await configFor('production')).not.toBe(first)
})

it('has no version in development', async () => {
  vi.stubEnv('NEXT_PUBLIC_APP_VERSION', '')
  expect(await configFor('development')).toBe('')
})

it('answers /version with the version of the build, never cached', async () => {
  vi.stubEnv('NEXT_PUBLIC_APP_VERSION', 'v1')
  const { GET } = await import('@/app/version/route')
  const response = GET()
  expect(await response.json()).toEqual({ version: 'v1' })
  expect(response.headers.get('cache-control')).toBe('no-store')
})

it('answers with no version when the build has none', async () => {
  vi.stubEnv('NEXT_PUBLIC_APP_VERSION', '')
  const { GET } = await import('@/app/version/route')
  expect(await GET().json()).toEqual({ version: null })
})
