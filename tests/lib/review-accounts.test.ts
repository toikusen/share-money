import { describe, expect, it } from 'vitest'
import { makeAccounts, requestId, targetOf } from '../../scripts/review-accounts.mjs'

describe('where the review accounts are made', () => {
  it('takes this Mac and its network', () => {
    for (const host of ['localhost', '127.0.0.1', 'my-mac.local', '192.168.1.5']) expect(targetOf(`http://${host}:54377`)).toBe(`http://${host}:54377`)
  })
  it('takes the real site only when it is named a second time, and over https', () => {
    expect(() => targetOf(undefined)).toThrow('nothing is assumed')
    expect(() => targetOf('https://abc.supabase.co')).toThrow('not on this Mac')
    expect(() => targetOf('https://abc.supabase.co', 'abd.supabase.co')).toThrow('not on this Mac')
    expect(() => targetOf('http://abc.supabase.co', 'abc.supabase.co')).toThrow('not https')
    expect(() => targetOf('https://localhost.evil.com')).toThrow('not on this Mac')
    expect(() => targetOf('http://localhost:1', 'abc.supabase.co')).toThrow('one of the two is wrong')
    expect(targetOf('https://abc.supabase.co', 'abc.supabase.co')).toBe('https://abc.supabase.co')
  })
})

/** Supabase, as far as the script asks it */
function supabase(users: { id: string; email: string; app_metadata?: object }[]) {
  const said: { method: string; path: string; body: Record<string, unknown> | undefined; token: string }[] = []
  const fetcher = async (address: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const url = new URL(address), body = init.body ? JSON.parse(init.body) : undefined
    said.push({ method: init.method, path: url.pathname, body, token: init.headers.authorization })
    const answer = url.pathname === '/auth/v1/admin/users' && init.method === 'GET' ? { users: url.searchParams.get('page') === '1' ? users : [] }
      : url.pathname.startsWith('/auth/v1/admin/users') ? { id: init.method === 'PUT' ? url.pathname.split('/').pop() : `new-${body.email}` }
      : url.pathname === '/auth/v1/token' ? { access_token: `token-${body.email}` }
      : url.pathname === '/rest/v1/trips' ? [{ invite_token: 'invite' }]
      : { trip_id: 'trip', status: 'created' }
    return new Response(JSON.stringify(answer))
  }
  return { said, fetcher: fetcher as unknown as typeof fetch }
}
const people = { origin: 'http://localhost:1', anon: 'anon', service: 'service', reviewer: { email: 'a@trial.test', password: 'p1', name: '林小華' }, friend: { email: 'b@trial.test', password: 'p2', name: '張小美' } }

describe('making them', () => {
  it('changes nothing when one address belongs to somebody else', async () => {
    const { said, fetcher } = supabase([{ id: 'real', email: 'B@trial.test', app_metadata: { provider: 'google' } }])
    await expect(makeAccounts({ ...people, fetcher })).rejects.toThrow('Nothing was changed')
    expect(said.every(s => s.method === 'GET')).toBe(true)
  })
  it('asks nothing at all when both addresses are the same, however they are written', async () => {
    for (const email of ['a@trial.test', 'A@Trial.test', ' a@trial.test ']) {
      const { said, fetcher } = supabase([])
      await expect(makeAccounts({ ...people, friend: { ...people.friend, email }, fetcher })).rejects.toThrow('the same address')
      expect(said).toEqual([])
    }
  })
  it('makes both, and has the other one write titles and notes', async () => {
    const { said, fetcher } = supabase([])
    expect(await makeAccounts({ ...people, fetcher })).toEqual({ remade: [false, false] })
    const byFriend = said.filter(s => s.path.endsWith('create_expense_once') && s.token === 'Bearer token-b@trial.test')
    expect(byFriend.length).toBeGreaterThan(0)
    expect(byFriend.every(s => s.body?.p_title && s.body?.p_note)).toBe(true)
  })
  it('only sets the password of those it made before', async () => {
    const mine = { made_for_review: true }
    const { said, fetcher } = supabase([{ id: 'one', email: 'a@trial.test', app_metadata: mine }, { id: 'two', email: 'b@trial.test', app_metadata: mine }])
    expect(await makeAccounts({ ...people, fetcher })).toEqual({ remade: [true, true] })
    expect(said.filter(s => s.path.startsWith('/auth/v1/admin') && s.method !== 'GET').map(s => [s.method, s.path, s.body])).toEqual([['PUT', '/auth/v1/admin/users/one', { password: 'p1' }], ['PUT', '/auth/v1/admin/users/two', { password: 'p2' }]])
  })
  it('asks for the same thing with the same id, so nothing is recorded twice', () => {
    expect(requestId('a', 'b', 'x')).toBe(requestId('a', 'b', 'x'))
    expect(requestId('a', 'b', 'x')).not.toBe(requestId('a', 'b', 'y'))
    expect(requestId('a')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/)
  })
})
