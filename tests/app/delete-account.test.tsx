import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'

const { write, leavePush } = vi.hoisted(() => ({ write: vi.fn(), leavePush: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }), redirect: () => { throw new Error('redirect') } }))
vi.mock('@/lib/write', async original => ({ ...await original<object>(), write }))
vi.mock('@/lib/push-client', () => ({ leavePush }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser: async () => ({ data: { user: null } }) } }) }))
import { deleteFromWebsite } from '@/components/settings/DeleteAccountButton'
import LoginPage from '@/app/(auth)/login/page'

describe('deleting the account on the website', () => {
  beforeEach(() => { write.mockReset(); leavePush.mockReset() })
  it('the notices of this browser end after the account, not before', async () => {
    write.mockImplementation(async () => { expect(leavePush).not.toHaveBeenCalled(); return { success: true } })
    expect(await deleteFromWebsite(false)).toEqual({ success: true })
    expect(write).toHaveBeenCalledExactlyOnceWith('deleteAccount')
    expect(leavePush).toHaveBeenCalledExactlyOnceWith(true)
  })
  it.each([{ error: 'x', apple: 'kept' }, { error: 'x', unsure: true }])('not deleted, or nobody knows: they stay on (%o)', async reply => {
    write.mockResolvedValue(reply)
    expect(await deleteFromWebsite(false)).toEqual(reply)
    expect(leavePush).not.toHaveBeenCalled()
  })
  it('only who chose so deletes without Apple', async () => {
    write.mockResolvedValue({ success: true, appleLeft: true })
    await deleteFromWebsite(true)
    expect(write).toHaveBeenCalledExactlyOnceWith('deleteAccount', true)
  })
  it.each([['left', true], [undefined, false], ['x', false]])('the login page says what is left to do at Apple (%s)', async (apple, says) => {
    const html = renderToStaticMarkup(await LoginPage({ searchParams: Promise.resolve({ apple }) }))
    expect(html.includes('使用 Apple 登入」，選 ShareMoney')).toBe(says)
  })
})
