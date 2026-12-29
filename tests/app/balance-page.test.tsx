import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ApprovalStatus, Currency } from '@/types/database'

const db = vi.hoisted(() => ({ tables: {} as Record<string, unknown>, photos: { data: [], error: null } as { data: unknown; error: unknown } }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }), notFound: () => { throw new Error('404') } }))
vi.mock('@/lib/actions/expenses', () => ({ createSettlementAction: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  getAuthUser: async () => ({ id: 'me' }),
  createClient: async () => ({
    from(table: string) {
      const result = { data: db.tables[table], error: null }
      const query = { select: () => query, eq: () => query, single: () => query, then: (ok: (r: unknown) => unknown) => Promise.resolve(result).then(ok) }
      return query
    },
    rpc: async (name: string) => (name === 'get_trip_avatars' ? db.photos : { data: [], error: null }),
  }),
}))

import BalancePage from '@/app/(app)/trips/[id]/balance/page'

let seq = 0
const row = (kind: string, paid_by: string, shares: Record<string, number>, approval_status: ApprovalStatus = 'approved', currency: Currency = 'TWD') => {
  const id = `x${++seq}`
  return {
    id, kind, paid_by, currency, title: `費用${seq}`, paid_at: '2026-07-01T04:00:00Z', created_at: '2026-07-01T04:00:00Z',
    amount: Object.values(shares).reduce((a, b) => a + b, 0),
    expense_splits: Object.entries(shares).map(([user_id, amount]) => ({ expense_id: id, user_id, amount, approval_status })),
  }
}
const spend = (paidBy: string, shares: Record<string, number>, status?: ApprovalStatus, currency?: Currency) => row('expense', paidBy, shares, status, currency)
const repay = (from: string, to: string, amount: number, status?: ApprovalStatus) => row('settlement', from, { [to]: amount }, status)

async function html(expenses: unknown[], fx?: { foreign_currency: Currency; exchange_rate: number }) {
  db.tables.expenses = expenses
  db.tables.trips = { id: 't1', name: '家庭旅行', type: 'travel', foreign_currency: null, exchange_rate: null, ...fx }
  return renderToStaticMarkup(await BalancePage({ params: Promise.resolve({ id: 't1' }) }))
}
/** Readable text: avatars (aria-hidden) and whitespace removed, so layout does not matter. */
const text = (markup: string) => markup
  .replace(/<span aria-hidden="true"[^>]*><span[^>]*>.<\/span><\/span>/gu, '')
  .replace(/<[^>]+>/g, '').replace(/\s+/g, '')

beforeEach(() => {
  db.photos = { data: [], error: null }
  db.tables.trip_members = [['me', '林小華'], ['mei', '張小美'], ['fen', '王淑芬'], ['guest', '周子晴']]
    .map(([id, display_name]) => ({ user_id: id, profiles: { id, display_name, offline_trip_id: id === 'guest' ? 't1' : null } }))
})

describe('balance page', () => {
  it('puts the photo over the letter, only for people who have one, without telling Google the page', async () => {
    db.photos = { data: [{ user_id: 'mei', google_url: 'https://lh3.googleusercontent.com/a/M', version: null }, { user_id: 'me', google_url: null, version: 'v1' }], error: null }
    const page = await html([spend('mei', { me: 2000 })])
    const face = (letter: string) => page.match(new RegExp(`<span aria-hidden="true"[^>]*><span[^>]*>${letter}(<img[^>]*>)?</span></span>`, 'u'))
    expect(face('美')?.[1]).toMatch(/src="https:\/\/lh3\.googleusercontent\.com\/a\/M"/)
    expect(face('美')?.[1]).toMatch(/referrerPolicy="no-referrer"/i)
    expect(face('華')?.[1]).toContain('src="/avatars/me/v1"')
    expect(face('芬')?.[1]).toBeUndefined()
    expect(text(page.replace(/<img[^>]*>/g, ''))).toContain('你要給張小美NT$2,000')
  })
  it('still settles, with letters, when photos cannot be read', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    db.photos = { data: null, error: { message: 'down' } }
    const page = await html([spend('mei', { me: 2000 })])
    expect(text(page)).toContain('你要給張小美NT$2,000')
    expect(page).not.toContain('<img')
    log.mockRestore()
  })
  it('says who gives whom, mine first, others without fading, no transfer count', async () => {
    const page = await html([spend('mei', { me: 2000 }), spend('fen', { guest: 850 })])
    const t = text(page)
    expect(t).toContain('你要給張小美NT$2,000記錄我已付款')
    expect(t.indexOf('你要給張小美')).toBeLessThan(t.indexOf('全員流向'))
    expect(t).toMatch(/全員流向.*周子晴（臨時）NT\$850付給王淑芬合計要收NT\$850/)
    // One list of transfers, not three
    expect(t).not.toMatch(/其他人的款項|大家要給誰/)
    expect(t).not.toMatch(/最少|筆結清|淡化/)
    expect(page).not.toContain('opacity-55')
  })

  it('never claims everyone is settled without a counted expense', async () => {
    for (const rows of [[], [spend('mei', { me: 500 }, 'rejected')]]) {
      const t = text(await html(rows))
      expect(t).not.toContain('結清了')
      expect(t).toMatch(/還沒有費用|沒有算進結算的費用/)
    }
  })

  it('everyone settled / only me settled', async () => {
    expect(text(await html([spend('mei', { me: 80 }), repay('me', 'mei', 80)]))).toContain('大家都結清了')
    const mine = text(await html([spend('mei', { fen: 650 })]))
    expect(mine).toContain('你已經結清了')
    expect(mine).not.toContain('大家都結清了')
  })

  it('payer: a fully pending payment is not asked for again', async () => {
    const t = text(await html([spend('mei', { me: 2837 }), repay('me', 'mei', 2837, 'pending')]))
    expect(t).toContain('等張小美確認收款')
    expect(t).not.toContain('記錄我已付款')
    expect(t).not.toContain('結清了')
  })

  it('payer: a partial payment shows pending and remaining apart', async () => {
    const t = text(await html([spend('mei', { me: 2837 }), repay('me', 'mei', 1000, 'pending')]))
    expect(t).toMatch(/剩餘NT\$1,837/)
    expect(t).toMatch(/待確認NT\$1,000/)
    expect(t).toContain('記錄我已付款')
  })

  describe('payer: money already sent but unconfirmed, and the pairing changed since', () => {
    const wait = '你付給張小美的錢還在等確認，請等確認後再付其他款項，以免多付。'
    const cases = {
      // 800 to 張小美 is pending, but only 500 of my debt still goes to them
      'partly to someone else': [spend('mei', { me: 800 }), repay('me', 'mei', 800, 'pending'), spend('fen', { mei: 300 })],
      // My whole debt now goes to 王淑芬
      'entirely to someone else': [spend('mei', { me: 300 }), repay('me', 'mei', 300, 'pending'), spend('fen', { mei: 300 })],
    }
    it.each(Object.entries(cases))('%s: asks to wait, before any pay button', async (_, rows) => {
      const t = text(await html(rows))
      expect(t).toContain('你要給王淑芬NT$300')
      expect(t).toContain(wait)
      expect(t.indexOf(wait)).toBeLessThan(t.indexOf('記錄我已付款'))
      expect(t).not.toContain('請先自行付款')
    })

    it('otherwise still says to pay first, also when the pending amount equals the transfer to the cent', async () => {
      for (const rows of [
        [spend('mei', { me: 800 }), spend('fen', { me: 300 })],
        [spend('mei', { me: 200.1 }), spend('mei', { me: 200.2 }), spend('fen', { me: 150 }),
          repay('me', 'mei', 200.1, 'pending'), repay('me', 'mei', 200.2, 'pending')],
      ]) {
        const t = text(await html(rows))
        expect(t).toContain('請先自行付款，這裡只做記錄。')
        expect(t).not.toContain('以免多付')
      }
    })
  })

  it('receiver: the confirm link appears only when something is pending', async () => {
    const waiting = await html([spend('me', { mei: 837 })])
    expect(text(waiting)).toContain('等對方登記付款')
    expect(waiting).not.toContain('href="/review"')

    const pending = await html([spend('me', { mei: 837 }), repay('mei', 'me', 837, 'pending')])
    expect(text(pending)).toContain('查看並確認收款')
    expect(pending).toContain('href="/review"')
  })

  it('receiver: a guest has no account, so I record it myself', async () => {
    const t = text(await html([spend('me', { guest: 100 })]))
    expect(t).toContain('周子晴要給你NT$100記錄收款')
    expect(t).not.toContain('等對方登記付款')
  })

  it('leaves the flow out when my own transfer is all there is, or everything is settled', async () => {
    for (const rows of [[spend('mei', { me: 80 })], [spend('mei', { me: 80, fen: 10 }), repay('me', 'mei', 80), repay('fen', 'mei', 10)], []]) {
      expect(text(await html(rows))).not.toContain('全員流向')
    }
    const page = await html([spend('mei', { me: 80 }), spend('fen', { me: 70 })])
    expect(text(page)).toContain('全員流向4人，還有2筆沒付，周子晴已打平')
    // Everything else starts closed
    expect(page).not.toMatch(/<details[^>]* open=""/)
  })

  it('flow: pending money is apart and not in what is still to come', async () => {
    const t = text(await html([
      spend('mei', { me: 2000, fen: 1000 }), spend('mei', { guest: 500 }),
      repay('me', 'mei', 300), repay('me', 'mei', 700, 'pending'), repay('fen', 'mei', 1000, 'pending'),
    ]))
    const flow = t.slice(t.indexOf('全員流向'), t.indexOf('金額怎麼算'))
    expect(flow).toContain('4人，還有2筆沒付，2筆待確認')
    expect(flow).toContain('你NT$1,000另有NT$700等張小美確認')
    expect(flow).toContain('王淑芬NT$1,000等張小美確認')
    expect(flow).toContain('還要收NT$1,500另有待確認NT$1,700')
    // The confirmed 300 is only in the calculation
    expect(t).toContain('已確認的還款你已付給張小美NT$300原本少付NT$2,000−已還NT$300＝還要付NT$1,700')
  })

  it('the calculation names what is waiting, so it adds up with the card', async () => {
    const calc = async (...rows: unknown[]) => { const t = text(await html(rows)); return t.slice(t.indexOf('金額怎麼算')) }
    const debt = spend('mei', { me: 2800 })
    // 2,000 = 1,500 still asked for on the card + 500 waiting
    expect(await calc(debt, repay('me', 'mei', 800), repay('me', 'mei', 500, 'pending')))
      .toContain('原本少付NT$2,800−已還NT$800＝還要付NT$2,000其中NT$500等確認')
    // Nothing confirmed yet: there is no sum, only the difference
    expect(await calc(debt, repay('me', 'mei', 500, 'pending'))).toContain('你少付NT$2,800先付NT$0分攤NT$2,800其中NT$500等確認')
    // More than is owed is not a part of it
    expect(await calc(debt, repay('me', 'mei', 3000, 'pending'))).toContain('分攤NT$2,800有NT$3,000等確認')
    expect(await calc(debt, repay('me', 'mei', 800))).not.toContain('等確認')
  })

  it('differences point left for less, right for more, on one scale', async () => {
    const page = await html([spend('mei', { me: 2000, fen: 1000, mei: 500 })])
    const bars = [...page.matchAll(/data-ahead="(-?[\d.]+)"[^>]*><span class="[^"]*(right|left)-1\/2[^"]*" style="width:([\d.]+)%"/g)].map(m => m.slice(1))
    expect(bars).toEqual([['-2000', 'right', String(2000 / 3000 * 50)], ['3000', 'left', '50'], ['-1000', 'right', String(1000 / 3000 * 50)], ['0', 'left', '0']])
    expect(text(page)).toContain('你少付NT$2,000先付NT$0分攤NT$2,000')
  })

  it('someone who left or deleted their account keeps their amounts', async () => {
    const t = text(await html([spend('gone', { me: 100, fen: 50 })]))
    expect(t).toContain('你要給未知成員NT$100')
    expect(t).toContain('付給未知成員合計要收NT$150')
  })

  it('without a usable rate it warns before any amount', async () => {
    const rows = [spend('mei', { me: 1000 }, 'approved', 'JPY')]
    for (const exchange_rate of [0, null as unknown as number]) {
      const t = text(await html(rows, { foreign_currency: 'JPY', exchange_rate }))
      expect(t.indexOf('金額不準')).toBeGreaterThan(-1)
      expect(t.indexOf('金額不準')).toBeLessThan(t.indexOf('NT$1,000'))
    }
    expect(text(await html(rows, { foreign_currency: 'JPY', exchange_rate: 0.2 }))).not.toContain('金額不準')
  })

  it('whole on the card, exact in the details, and the details say how one becomes the other', async () => {
    const page = text(await html([spend('mei', { me: 333.33 })]))
    const [card, calc] = [page.slice(0, page.indexOf('金額怎麼算')), page.slice(page.indexOf('金額怎麼算'))]
    expect(card).toContain('你要給張小美NT$333記錄')
    expect(card).not.toContain('.')
    // 少付, 分攤, the listed expense, and 張小美's own block
    expect(calc.match(/NT\$333\.33/g)!.length).toBeGreaterThanOrEqual(4)
    expect(calc).toContain('取整數，要付NT$333')
    expect(calc).toContain('取整數，要收NT$333')

    const part = text(await html([spend('mei', { me: 333.33 }), repay('me', 'mei', 100)]))
    expect(part).toContain('原本少付NT$333.33−已還NT$100−取整數NT$0.33＝還要付NT$233')
  })

  it('marks the foreign estimate as 約', async () => {
    const t = text(await html([spend('mei', { me: 14185 }, 'approved', 'JPY')], { foreign_currency: 'JPY', exchange_rate: 0.2 }))
    expect(t).toContain('NT$2,837約14,185日圓')
    expect(t).toContain('1日圓換NT$0.2')
  })
})
