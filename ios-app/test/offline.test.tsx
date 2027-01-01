import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/** The entry whose details are open from the start, which is the first thing in the list that starts with null: nothing can be pressed in here. */
const opened = vi.hoisted(() => ({ id: null as string | null }))
vi.mock('react', async load => {
  const react = await load<typeof import('react')>()
  return { ...react, useState: (first: unknown) => {
    const { id } = opened
    if (first !== null || !id) return react.useState(first)
    opened.id = null
    return react.useState({ id })
  } }
})
// Its photo starts with null too.
vi.mock('@/components/MemberAvatar', () => ({ MemberAvatar: () => null }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }) }))
vi.mock('../src/boot', () => ({ keeping: { open: async () => null, changes: () => 0, subscribe: () => () => {} } }))

import { ExpenseList } from '@/components/expenses/ExpenseList'
import type { AppLedger, AppTrips } from '@/lib/app-ledger'
import { settlementLine } from '@/lib/utils/settlement-line'
import { buildSettlementView } from '@/lib/utils/settlement-view'
import { Balance } from '../src/Balance'
import type { Found } from '../src/keeping'
import { Ledger } from '../src/Ledger'
import { createReading, offline } from '../src/offline'
import { OfflinePage, timeOf } from '../src/OfflinePages'

const ID = '11111111-0000-4000-8000-000000000001', AT = Date.parse('2026-12-31T13:05:00Z')
const LEDGER = `/trips/${ID}`, BALANCE = `${LEDGER}/balance`
const trip = { id: ID, name: '東京', type: 'travel', created_by: 'me', created_at: '', start_date: '2026-12-30', end_date: '2026-12-31', foreign_currency: null, exchange_rate: null }
const NAMES: Record<string, string> = { me: '小華', mei: '小美', fen: '阿芬', mom: '媽媽' }
const members = Object.entries(NAMES).map(([id, display_name]) => ({ id, display_name, created_at: '', offline_trip_id: id === 'mom' ? ID : null, deleted_at: null }))
const entry = (id: string, kind: string, paid_by: string, shares: Record<string, number>, status = 'approved', more = {}) => ({
  id, kind, paid_by, created_by: paid_by, title: `費用 ${id}`, note: '備註', version: 1, currency: 'TWD', paid_at: '2026-12-31T04:00:00Z', created_at: '', payer: null,
  amount: Object.values(shares).reduce((sum, share) => sum + share, 0), expense_splits: Object.entries(shares).map(([user_id, amount]) => ({ expense_id: id, user_id, amount, approval_status: status })), ...more,
})
/** I owe 小美, my guest owes her too, and there is something of everything that can be done. */
const OWING = [entry('e1', 'expense', 'mei', { me: 500, mom: 300 }, 'approved', { hidden: true }), entry('e2', 'expense', 'me', { me: 20 }), entry('s1', 'settlement', 'me', { mei: 10 }, 'pending'), entry('s2', 'settlement', 'me', { mei: 20 })]
/** They sent me something that waits for me. */
const GETTING = [entry('e1', 'expense', 'me', { mei: 500, fen: 100 }), entry('s1', 'settlement', 'mei', { me: 200 }, 'pending')]
function ledger(expenses: object[]): AppLedger {
  const view = buildSettlementView({ records: expenses as never, memberIds: Object.keys(NAMES), meId: 'me', foreignCurrency: null, exchangeRate: null })
  return { me: 'me', hiddenMark: 'm', trip, members, expenses, rateMissing: false, settlement: { view, line: settlementLine(view, 'me', id => NAMES[id]) } } as unknown as AppLedger
}
const trips = (...names: string[]) => ({ trips: { me: 'me', hiddenMark: 'm', name: '新成員 me', pending: 3, trips: names.map((name, i) => ({ ...trip, id: `t${i}`, name, members: [{ count: 2 }] })) } as unknown as AppTrips })
const render = (path: string, found: Found | undefined) => renderToStaticMarkup(<OfflinePage path={path} found={found} retry={() => {}} />)
const words = (markup: string) => markup.replace(/<svg.*?<\/svg>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
/** Everything that can be pressed or filled in, by what it says */
const controls = (markup: string) => [...markup.matchAll(/<(button|a|summary|input|select|textarea|form)\b([^>]*)>(?:(.*?)<\/\1>)?/g)]
  .map(([, tag, attributes, inside = '']) => `${tag} ${/aria-label="([^"]*)"/.exec(attributes)?.[1] ?? words(inside)}`)

beforeEach(() => { opened.id = null })

describe('what can be pressed without a connection', () => {
  it('the list: only the ledgers', () => {
    const markup = render('/trips', { page: trips('東京', '大阪'), at: AT })
    expect(controls(markup)).toEqual(['button 再試一次', expect.stringMatching(/^a 東京/), expect.stringMatching(/^a 大阪/)])
  })
  it('the list without ledgers', () => {
    const markup = render('/trips', { page: trips(), at: AT })
    expect(controls(markup)).toEqual(['button 再試一次'])
    expect(words(markup)).toContain('那時還沒有帳本')
  })
  const READS = [/^button 再試一次$/, /^a .*看結算$/, /^button .*12\/3[01]/, /^button (全部|與我相關) \d/, /^button (費用 e\d|你還給|小美還給)/, /^summary 已處理/]
  it('a ledger: the settlement, the days, the filters and the entries', () => {
    const found = controls(render(LEDGER, { page: { ledger: ledger(OWING) }, at: AT }))
    expect(found.filter(name => !READS.some(read => read.test(name)))).toEqual([])
    for (const read of READS) expect(found.some(name => read.test(name)), String(read)).toBe(true)
  })
  it('a ledger without expenses does not ask for one', () => {
    const markup = render(LEDGER, { page: { ledger: ledger([]) }, at: AT })
    expect(controls(markup)).toEqual(['button 再試一次', expect.stringMatching(/^a .*看結算$/), expect.stringContaining('12/30'), expect.stringContaining('12/31')])
    expect(words(markup)).toContain('還沒有費用')
    expect(words(markup)).not.toContain('記一筆')
  })
  it.each(['e1', 'e2', 's1', 's2'])('the details of an entry: only 關閉 (%s)', id => {
    opened.id = id
    const markup = render(LEDGER, { page: { ledger: ledger(OWING) }, at: AT })
    expect(controls(markup.slice(markup.indexOf('role="dialog"')))).toEqual(['button 關閉'])
  })
  it.each([['what I owe', OWING], ['what I get', GETTING], ['nothing', []], ['settled', [entry('e2', 'expense', 'me', { me: 20 })]]])('the settlement, %s: only what opens how it was worked out', (_, expenses) => {
    const [retry, ...others] = controls(render(BALANCE, { page: { ledger: ledger(expenses) }, at: AT }))
    expect(retry).toBe('button 再試一次')
    expect(others.filter(name => !name.startsWith('summary '))).toEqual([])
  })
  it.each(['/settings', '/review', '/trips/new', `${LEDGER}/members`, `${LEDGER}/activity`, `${LEDGER}/settings`, '/join/x', '/claim/x'])('%s: only to try again', path => {
    const markup = render(path, null)
    expect(words(markup)).toContain('這一頁要連線才看得到')
    expect(controls(markup)).toEqual(['button 再試一次'])
  })
  it.each<[string, Found | undefined, string, string[]]>([
    ['locked', 'locked', '請先把手機解鎖', ['button 再試一次']], ['nothing', null, '現在連不上，還沒有載入。', ['button 再試一次']], ['not read yet', undefined, '載入中…', []],
  ])('%s', (_, found, text, left) => {
    for (const path of ['/trips', LEDGER, BALANCE]) {
      expect(words(render(path, found))).toContain(text)
      expect(controls(render(path, found))).toEqual(left)
    }
  })
})

describe('how old it is', () => {
  it('is the time the server was asked, on this phone', () => {
    expect(timeOf(AT, 'Asia/Taipei')).toBe('12/31 21:05')
    expect(timeOf(AT, 'Asia/Tokyo')).toBe('12/31 22:05')
    expect(timeOf(Date.parse('2026-12-31T16:05:00Z'), 'Asia/Taipei')).toBe('1/1 00:05')
  })
  it('is on every page, and next to what I have to pay', () => {
    for (const [path, page] of [['/trips', trips('東京')], [LEDGER, { ledger: ledger(OWING) }], [BALANCE, { ledger: ledger(OWING) }]] as const) expect(words(render(path, { page, at: AT }))).toContain(`現在連不上。這是 ${timeOf(AT)} 的資料，只能看，不能記。`)
    const note = `${timeOf(AT)} 的金額，付款前請先連上網確認`
    const owing = words(render(BALANCE, { page: { ledger: ledger(OWING) }, at: AT }))
    expect(owing).toContain(note)
    expect(owing).not.toContain('這裡只做記錄')
    expect(words(render(BALANCE, { page: { ledger: ledger(GETTING) }, at: AT }))).not.toContain(note)
  })
})

describe('with a connection all of it is there as before', () => {
  it('the ledger', () => {
    const names = controls(renderToStaticMarkup(<Ledger data={ledger(OWING)} />))
    expect(names).toEqual(expect.arrayContaining([expect.stringMatching(/^a 4 人/), 'a 操作紀錄', 'a 設定', expect.stringContaining('記一筆')]))
    expect(words(renderToStaticMarkup(<Ledger data={ledger([])} />))).toContain('點「記一筆」開始')
  })
  it('the details of an entry', () => {
    const list = (id: string) => {
      opened.id = id
      const { expenses } = ledger(OWING)
      return controls(renderToStaticMarkup(<ExpenseList tripId={ID} expenses={expenses} members={members} currentUserId="me" exchangeRate={null} foreignCurrency={null} startDate={null} endDate={null} />)).join()
    }
    expect(list('e1')).toMatch(/原.*檢舉這筆費用/)
    expect(list('e2')).toMatch(/刪除費用.*編輯費用/)
    expect(list('s1')).toContain('刪除還款')
  })
  it('the settlement', () => {
    expect(controls(renderToStaticMarkup(<Balance data={ledger(OWING)} />)).filter(name => !name.startsWith('summary'))).not.toEqual([])
    expect(words(renderToStaticMarkup(<Balance data={ledger(OWING)} />))).toContain('這裡只做記錄')
    expect(controls(renderToStaticMarkup(<Balance data={ledger(GETTING)} />))).toContain('a 查看並確認收款')
  })
})

describe('what was found', () => {
  const found = { page: trips('東京'), at: AT }
  function phone() {
    let round = 0
    const told = new Set<() => void>()
    const answers: ((found: Found) => void)[] = []
    return { answers, change() { round++; told.forEach(tell => tell()) }, keeping: { open: () => new Promise<Found>(done => { answers.push(done) }), changes: () => round, subscribe: (tell: () => void) => { told.add(tell); return () => { told.delete(tell) } } } }
  }
  it('is there for its page only, and until something changes', async () => {
    const { answers, change, keeping } = phone(), reading = createReading(keeping), heard = vi.fn()
    const stop = reading.subscribe(heard), looked = reading.look('/trips')
    expect(reading.at('/trips')).toBeUndefined()
    answers[0](found); await looked
    expect(heard).toHaveBeenCalledTimes(1)
    expect(reading.at('/trips')).toBe(found)
    expect(reading.at(LEDGER)).toBeUndefined()
    change()
    expect(heard).toHaveBeenCalledTimes(2)
    expect(reading.at('/trips')).toBeUndefined()
    stop(); change()
    expect(heard).toHaveBeenCalledTimes(2)
  })
  it('does not count when something changed while it was read', async () => {
    const { answers, change, keeping } = phone(), reading = createReading(keeping), looked = reading.look('/trips')
    change(); answers[0](found); await looked
    expect(reading.at('/trips')).toBeUndefined()
  })
  it('is what was asked for last, whatever comes last', async () => {
    const { answers, keeping } = phone(), reading = createReading(keeping)
    const both = [reading.look('/trips'), reading.look(LEDGER)]
    answers[1](null); answers[0](found); await Promise.all(both)
    expect(reading.at(LEDGER)).toBeNull()
  })
})
it('says that it is open, and the name of the ledger, until it is left', () => {
  const heard = vi.fn(), stop = offline.subscribe(heard), leave = offline.enter('東京')
  expect([offline.isOpen(), offline.title()]).toEqual([true, '東京'])
  leave()
  expect([offline.isOpen(), offline.title()]).toEqual([false, ''])
  expect(heard).toHaveBeenCalledTimes(2)
  stop()
})
