import { afterEach, expect, it, vi } from 'vitest'
import { unstable_doesMiddlewareMatch as redirects } from 'next/experimental/testing/server'
import { dynamic, GET } from '@/app/.well-known/apple-app-site-association/route'
import { config } from '@/middleware'

afterEach(() => vi.unstubAllEnvs())
const TEAM = 'TEAM123456'

it('Apple gets the two kinds of invite links for the app, and nothing else', async () => {
  vi.stubEnv('APPLE_SIGNIN_TEAM_ID', ` ${TEAM}\n`)
  const response = GET()
  expect([response.status, response.headers.get('content-type')]).toEqual([200, 'application/json'])
  expect(await response.json()).toEqual({
    applinks: {
      details: [{
        appIDs: [`${TEAM}.com.tuyucheng.sharemoney`],
        // The first that fits counts
        components: [{ '/': '/join/invalid', exclude: true }, { '/': '/join/*' }, { '/': '/claim/*' }],
      }],
    },
  })
})
it.each(['', 'short', 'team123456', `${TEAM}7`, `${TEAM}.x`, `"${TEAM}"`, 'TEAM 23456'])('not there while the team is %j, and it is not repeated', async team => {
  vi.stubEnv('APPLE_SIGNIN_TEAM_ID', team)
  const logged = ['log', 'warn', 'error'].map(level => vi.spyOn(console, level as 'log'))
  const response = GET()
  expect([response.status, await response.text()]).toEqual([404, ''])
  for (const log of logged) { expect(log).not.toHaveBeenCalled(); log.mockRestore() }
})
it('not there without any team', () => {
  vi.stubEnv('APPLE_SIGNIN_TEAM_ID', undefined)
  expect(GET().status).toBe(404)
})
// At build time there is no team yet, and Apple follows no redirect.
it('is answered anew every time, and never by the sign-in page', () => {
  expect(dynamic).toBe('force-dynamic')
  expect(redirects({ config, nextConfig: {}, url: '/.well-known/apple-app-site-association' })).toBe(false)
  expect(redirects({ config, nextConfig: {}, url: '/trips/x' })).toBe(true)
})
