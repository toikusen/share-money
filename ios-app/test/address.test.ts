import { afterEach, describe, expect, it, vi } from 'vitest'
import config from '../vite.config'

const site = (mode: string, host: string) => { vi.stubEnv('TRIAL_HOST', host); return JSON.parse(config({ mode }).define!.__SITE__ as string) as string }
afterEach(() => { vi.unstubAllEnvs() })

describe('the address the app is built for', () => {
  it.each(['localhost', 'my-mac.local', '10.0.0.5', '192.168.1.20', '172.16.0.1', '172.20.10.2', '172.29.1.1', '172.31.255.254'])('the trial takes %s', host => {
    expect(site('trial', host)).toBe(`http://${host}:3377`)
  })
  it.each(['172.15.0.1', '172.32.0.1', '172.2.0.1', '172.200.0.1', '172.20.10', '172.20.10.2.example.com', '1172.20.10.2', '11.0.0.1', '192.169.0.1', '8.8.8.8', 'example.com', 'user@172.20.10.2'])('the trial refuses %s', host => {
    expect(() => site('trial', host)).toThrow('Not an address for trial')
  })
  it('the released app only knows https, whatever the trial is set to', () => {
    expect(site('release', '172.20.10.2')).toMatch(/^https:\/\//)
  })
  it('with everything the released app has, a trial still only knows this Mac, and lies elsewhere', () => {
    const built = (mode: string) => { const { define, build } = config({ mode }); return [define!.__TRIAL__, build!.outDir!.split('/').at(-1)] }
    expect([built('trial'), built('release')]).toEqual([['true', 'trial'], ['false', 'release']])
    vi.stubEnv('TRIAL_WHOLE', '1')
    expect([built('trial'), built('release')]).toEqual([['false', 'trial-whole'], ['false', 'release']])
    expect(site('trial', 'localhost')).toBe('http://localhost:3377')
    expect(() => site('trial', 'example.com')).toThrow('Not an address for trial')
  })
})
