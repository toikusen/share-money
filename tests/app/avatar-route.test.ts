import { beforeEach, describe, expect, it, vi } from 'vitest'

const rpc = vi.fn()
const session = vi.hoisted(() => ({ user: { id: 'me' } as { id: string } | null }))
vi.mock('@/lib/supabase/server', () => ({ getAuthUser: async () => session.user, createClient: async () => ({ rpc }) }))

import { GET } from '@/app/avatars/[userId]/[version]/route'
import { loadTripPhotos } from '@/lib/avatars'

const ID = 'a0000000-0000-4000-8000-000000000001'
const V = 'b0000000-0000-4000-8000-000000000002'
const get = (userId = ID, version = V) => GET(new Request('http://x/'), { params: Promise.resolve({ userId, version }) })
const seen = async (res: Response) => [res.status, Object.fromEntries(res.headers), await res.text()]

beforeEach(() => {
  vi.resetAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  session.user = { id: 'me' }
  rpc.mockResolvedValue({ data: [{ mime: 'image/png', image: 'AAEC\n/w==' }], error: null })
})

describe('GET /avatars/[userId]/[version]', () => {
  it('returns the bytes with the stored type, cached by this browser only', async () => {
    const res = await get()
    expect(res.status).toBe(200)
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([0, 1, 2, 255])
    expect(res.headers.get('content-type')).toBe('image/png')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('cache-control')).toBe('private, max-age=31536000, immutable')
    expect(rpc).toHaveBeenCalledWith('get_avatar_image', { p_user_id: ID, p_version: V })
  })
  it('answers the same for signed out, not visible, malformed and unexpected types', async () => {
    rpc.mockResolvedValue({ data: [], error: null })
    const hidden = await seen(await get())
    expect(hidden).toEqual([404, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }, ''])
    rpc.mockResolvedValue({ data: null, error: null })
    expect(await seen(await get())).toEqual(hidden)
    rpc.mockResolvedValue({ data: [{ mime: 'image/svg+xml', image: 'AAAA' }], error: null })
    expect(await seen(await get())).toEqual(hidden)
    rpc.mockReset()
    expect(await seen(await get('x'))).toEqual(hidden)
    expect(await seen(await get(ID, 'latest'))).toEqual(hidden)
    session.user = null
    expect(await seen(await get())).toEqual(hidden)
    expect(rpc).not.toHaveBeenCalled()
  })
  it('never lets a failed lookup be cached', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'down' } })
    const res = await get()
    expect([res.status, res.headers.get('cache-control')]).toEqual([503, 'no-store'])
  })
})

describe('loadTripPhotos', () => {
  const load = () => loadTripPhotos({ rpc } as never, 't1')
  it('maps uploads to our own address and Google photos to theirs', async () => {
    rpc.mockResolvedValue({ data: [
      { user_id: 'a', google_url: null, version: V },
      { user_id: 'b', google_url: 'https://lh3.googleusercontent.com/a/B', version: null },
      { user_id: 'c', google_url: null, version: null },
    ], error: null })
    expect(await load()).toEqual({ a: `/avatars/a/${V}`, b: 'https://lh3.googleusercontent.com/a/B' })
  })
  it('falls back to letters for everyone when the lookup fails', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'function does not exist' } })
    expect(await load()).toEqual({})
  })
})
