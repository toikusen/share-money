import type { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const rpc = vi.fn()
const orders: string[] = []

/** Records the order of the members and fails, which stops the page right there. */
const query = () => ledgerQuery({}, (asked: URLSearchParams) => {
  orders.push(...asked.get('members_0.order')!.split(','))
  return { data: null, error: { message: 'stop' } }
})

vi.mock('server-only', () => ({}))
vi.mock('@/lib/actions/members', () => ({ claimOfflineMemberAction: vi.fn() }))
vi.mock('@/lib/site-url', () => ({ getRequestSiteUrl: async () => 'https://example.test' }))
vi.mock('@/lib/supabase/server', () => ({
  getAuthUser: async () => ({ id: 'me' }),
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'me' } } }) }, rpc, from: query }),
}))

import { ledgerQuery } from '../fake-ledger.mjs'
import ClaimPage from '@/app/(auth)/claim/[token]/page'
import TripPage from '@/app/(app)/trips/[id]/page'

const claimPage = async (currentName: string | null, error?: string) => {
  rpc.mockResolvedValue({ data: [{ trip_name: '帳本', member_name: '媽媽', expense_count: 3, current_name: currentName }], error: null })
  return renderToStaticMarkup(await ClaimPage({
    params: Promise.resolve({ token: 'tok' }), searchParams: Promise.resolve({ error }),
  }) as ReactElement)
}

beforeEach(() => { orders.length = 0; vi.spyOn(console, 'error').mockImplementation(() => {}) })

describe('/claim/[token]', () => {
  it('sends someone who is already in the trip to the creator, with nothing to confirm', async () => {
    for (const html of [await claimPage('小美'), await claimPage('小美', 'MERGE_NOT_OWNER')]) {
      expect(html).toContain('請帳本建立者或管理者處理')
      expect(html).not.toContain('<form')
    }
  })
  it('still lets a newcomer confirm', async () => {
    const html = await claimPage(null)
    expect(html).toContain('以成員身分加入')
    expect(html).toContain('<form')
  })
})

describe('/trips/[id]', () => {
  it('reads the members in a fixed order: the first one pays the odd cents', async () => {
    await expect(TripPage({ params: Promise.resolve({ id: 't' }) })).rejects.toThrow('無法載入帳本')
    expect(orders).toEqual(['joined_at.asc', 'user_id.asc'])
  })
})
