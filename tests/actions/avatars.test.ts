import { beforeEach, describe, expect, it, vi } from 'vitest'

const rpc = vi.fn()
const session = vi.hoisted(() => ({ user: { id: 'me' } as { id: string } | null }))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: session.user } }) }, rpc }),
}))

import { revalidatePath } from 'next/cache'
import { switchAvatarAction, uploadAvatarAction } from '@/lib/actions/avatars'

const form = (image?: unknown) => {
  const data = new FormData()
  if (image !== undefined) data.set('image', image as Blob)
  return data
}
const file = (bytes: number) => new File([new Uint8Array(bytes).fill(7)], 'me.jpg', { type: 'image/jpeg' })

beforeEach(() => {
  vi.resetAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  session.user = { id: 'me' }
  rpc.mockResolvedValue({ data: null, error: null })
})

describe('uploadAvatarAction', () => {
  it('saves my own photo as the signed-in user, then refreshes every page', async () => {
    expect(await uploadAvatarAction(null, form(file(3)))).toEqual({ success: true })
    expect(rpc).toHaveBeenCalledWith('set_avatar', { p_user_id: 'me', p_mode: 'upload', p_image: 'BwcH' })
    expect(revalidatePath).toHaveBeenCalledWith('/', 'layout')
  })
  it('passes a 臨時成員 on; the database decides whether I may', async () => {
    await uploadAvatarAction('mom', form(file(3)))
    expect(rpc.mock.calls[0][1].p_user_id).toBe('mom')
    rpc.mockResolvedValue({ error: { message: 'NOT_ALLOWED', code: 'P0001' } })
    expect(await uploadAvatarAction('mom', form(file(3)))).toEqual({ error: expect.stringContaining('不能更換') })
  })
  it('refuses missing, empty, non-file and oversized input before the database', async () => {
    expect(await uploadAvatarAction(null, form())).toEqual({ error: expect.stringContaining('不是可以用的照片') })
    expect(await uploadAvatarAction(null, form(file(0)))).toEqual({ error: expect.stringContaining('不是可以用的照片') })
    expect(await uploadAvatarAction(null, form('<svg/>'))).toEqual({ error: expect.stringContaining('不是可以用的照片') })
    expect(await uploadAvatarAction(null, form(file(100 * 1024 + 1)))).toEqual({ error: expect.stringContaining('太大') })
    expect(rpc).not.toHaveBeenCalled()
    await uploadAvatarAction(null, form(file(100 * 1024)))
    expect(rpc).toHaveBeenCalledTimes(1)
  })
  it('does nothing when signed out', async () => {
    session.user = null
    expect(await uploadAvatarAction(null, form(file(3)))).toEqual({ error: expect.stringContaining('請重新登入') })
    expect(rpc).not.toHaveBeenCalled()
  })
  it('does not claim success, or refresh, when saving fails', async () => {
    rpc.mockResolvedValue({ error: { message: 'INVALID_IMAGE', code: 'P0001' } })
    expect(await uploadAvatarAction(null, form(file(3)))).toEqual({ error: expect.stringContaining('JPG') })
    rpc.mockResolvedValue({ error: { message: 'fetch failed' } })
    expect(await uploadAvatarAction(null, form(file(3)))).toEqual({ error: expect.stringContaining('不確定'), unsure: true })
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

describe('switchAvatarAction', () => {
  it('switches without an image', async () => {
    expect(await switchAvatarAction(null, 'text')).toEqual({ success: true })
    expect(rpc).toHaveBeenCalledWith('set_avatar', { p_user_id: 'me', p_mode: 'text', p_image: null })
  })
  it('refuses any other mode', async () => {
    expect(await switchAvatarAction(null, 'upload' as 'text')).toHaveProperty('error')
    expect(rpc).not.toHaveBeenCalled()
  })
})
