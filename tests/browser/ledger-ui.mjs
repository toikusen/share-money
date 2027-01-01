/**
 * Browser test for SHARE-LEDGER-UI-1: the ledger page (one-line settlement,
 * scrolling daily chart, 記一筆 at the bottom) and the settlement page (who pays
 * whom, how the amounts come about), in Chromium and WebKit. Also the list of
 * ledgers by year (SHARE-YEAR-1).
 *
 *   node tests/browser/ledger-ui.mjs [chromium|webkit]
 *
 * Headless, with its own in-memory Supabase, on the same stand-in build as
 * settlement-refresh.mjs: SKIP_BUILD=1 reuses one. ONLY=<text> runs the tests
 * whose name contains it. SHOTS=<existing folder> saves screenshots. Needs
 * `npx playwright-core install chromium-headless-shell webkit` once.
 */
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import http from 'node:http'
import path from 'node:path'
import { chromium, webkit } from 'playwright-core'
import { countOf, newHiding, restAnswer } from '../fake-ledger.mjs'
import { endWithMe } from './leave-nothing.mjs'

const APP_PORT = Number(process.env.APP_PORT ?? 3277)
const API_PORT = Number(process.env.API_PORT ?? 54477)
const APP = `http://localhost:${APP_PORT}`
const { SHOTS, ONLY } = process.env
const ENGINES = Object.entries({ chromium, webkit }).filter(([name]) => !process.argv[2] || name === process.argv[2])
const TIME_ZONE = 'Asia/Taipei'

function check(condition, message) {
  if (!condition) throw new Error(message)
}

// ---------- Ledgers. Days are counted from today, so "today" is really today. ----------

const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE })
const day = offset => dayFormat.format(new Date(Date.now() + offset * 86_400_000))
const short = offset => day(offset).split('-').slice(1).map(Number).join('/')
const PEOPLE = {
  me: '林小華', mei: '張小美', ming: '陳志明', fen: '王淑芬', hao: '許家豪', rong: '吳佩蓉', qi: '林佳琪',
  long: 'Bartholomew-Featherstonehaugh 一二三四五六七八',
}
let seq = 0
const split = (id, shares, status) => Object.entries(shares).map(([user_id, amount]) => ({ expense_id: id, user_id, amount, approval_status: status }))
const evenly = (amount, ids) => Object.fromEntries(ids.map(id => [id, amount / ids.length]))

function spend(offset, title, amount, paidBy, { currency = 'JPY', among = ['me', 'mei', 'ming', 'fen'], shares, time = '12:00', status = 'approved', by = 'me' } = {}) {
  const id = `e${++seq}`
  const at = `${day(offset)}T${time}:00+08:00`
  return {
    id, kind: 'expense', title, amount, currency, paid_by: paidBy, created_by: by, note: null, version: 1, paid_at: new Date(at).toISOString(),
    created_at: `2026-01-01T00:00:00.${String(seq).padStart(6, '0')}Z`, payer: { id: paidBy, display_name: PEOPLE[paidBy] },
    expense_splits: split(id, shares ?? evenly(amount, among), status),
  }
}
function repay(offset, from, to, amount, status = 'approved', currency = 'TWD') {
  return { ...spend(offset, '還款', amount, from, { currency, shares: { [to]: amount }, status, by: from }), kind: 'settlement' }
}

const FX = { foreign_currency: 'JPY', exchange_rate: 0.2 }
/** Everybody's share is NT$3,000 of ¥60,000; I paid 1,000, 小美 6,000, 志明 3,000, 淑芬 2,000. */
const five = offset => [
  spend(offset, '超商宵夜', 5000, 'me', { time: '21:10' }),
  spend(offset + 1, '迪士尼門票', 10000, 'ming', { time: '09:05' }),
  spend(offset + 2, '兩晚住宿', 30000, 'mei', { time: '15:00' }),
  spend(offset + 3, '拉麵', 6000, 'fen', { time: '19:20' }),
  spend(offset + 4, '築地市場早餐', 4000, 'fen', { time: '08:15' }),
  spend(offset + 4, '機場快線', 5000, 'ming', { time: '08:40' }),
]

/** The rows of `seven`, with people changing places */
function unmatched(swap) {
  const id = who => swap[who] ?? who
  const shares = list => ({ currency: 'TWD', shares: Object.fromEntries(Object.entries(list).map(([who, amount]) => [id(who), amount])) })
  return {
    trip: { name: '七人小旅行' },
    people: Object.keys(PEOPLE).slice(0, 7),
    rows: [
      spend(-3, '民宿', 4300, id('mei'), shares({ me: 2800, fen: 1000, qi: 500 })),
      spend(-2, '租車', 2000, id('hao'), shares({ ming: 1200, rong: 800 })),
      repay(-1, id('me'), id('mei'), 800), repay(0, id('me'), id('mei'), 500, 'pending'), repay(0, id('ming'), id('hao'), 1200, 'pending'),
    ],
  }
}

const LEDGERS = {
  five: () => ({ trip: { name: '東京五日遊', start_date: day(-4), end_date: day(0), ...FX }, rows: five(-4) }),
  ended: () => ({ trip: { name: '東京五日遊', start_date: day(-9), end_date: day(-5), ...FX }, rows: five(-9) }),
  month: () => ({
    trip: { name: '東京一個月', start_date: day(-22), end_date: day(7), ...FX },
    rows: Array.from({ length: 23 }, (_, i) => spend(i - 22, `第 ${i + 1} 天`, i === 11 ? 30000 : 1000 + ((i * 7) % 11) * 1000, ['me', 'mei', 'ming', 'fen'][i % 4])),
  }),
  plain: () => ({
    trip: { name: '朋友聚會', type: 'dining' },
    rows: [spend(0, '年末聚餐', 4000, 'me', { currency: 'TWD', time: '00:01' }), spend(-1, '交換禮物', 2000, 'mei', { currency: 'TWD' }), spend(-2, '場地租借', 1500, 'ming', { currency: 'TWD' }), spend(-3, '飲料', 500, 'fen', { currency: 'TWD' })],
  }),
  multi: () => ({
    trip: { name: '東京五日遊', start_date: day(-4), end_date: day(0), ...FX },
    rows: [...five(-4), spend(-2, '門票', 9000, 'ming', { shares: { me: 9000 } })],
  }),
  paid: () => ({
    trip: { name: '東京五日遊', start_date: day(-4), end_date: day(0), ...FX },
    rows: [...five(-4), repay(0, 'me', 'mei', 2050), repay(0, 'fen', 'mei', 1000, 'pending')],
  }),
  zero: () => ({ trip: { name: '還沒開始', start_date: day(3), end_date: day(9), ...FX }, rows: [] }),
  future: () => ({ trip: { name: '春天去玩', start_date: day(20), end_date: day(24), ...FX }, rows: [spend(-1, '機票', 40000, 'mei'), spend(0, '訂金', 5000, 'me')] }),
  years: () => ({ trip: { name: '日期填錯', start_date: '0226-01-01', end_date: day(0), ...FX }, rows: five(-4) }),
  // the end is before the start
  backwards: () => ({ trip: { name: '日期顛倒', start_date: day(0), end_date: day(-4), ...FX }, rows: five(-4) }),
  mixed: () => ({
    trip: { name: '一二三四五六七八九十一二三四五六七八九十長名字的帳本', start_date: day(-2), end_date: day(0), ...FX },
    rows: [spend(-1, 'Supercalifragilisticexpialidocious-Supercalifragilistic', 98765432, 'mei'), spend(0, '計程車', 1234.5, 'me', { currency: 'TWD' }), spend(0, '便當', 1000, 'fen'),
      spend(0, '以前被拒絕的', 70000, 'mei', { status: 'rejected' })],
  }),
  // 7 people, 3 receivers: I already sent part, one is waiting, one is confirmed
  seven: () => ({
    trip: { name: '七人小旅行' },
    people: Object.keys(PEOPLE).slice(0, 7),
    rows: [
      spend(-3, '民宿', 4300, 'mei', { currency: 'TWD', shares: { me: 2800, fen: 1000, qi: 500 } }),
      spend(-2, '租車', 2000, 'hao', { currency: 'TWD', shares: { ming: 1200, rong: 800 } }),
      repay(-1, 'me', 'mei', 800), repay(0, 'me', 'mei', 500, 'pending'), repay(0, 'ming', 'hao', 1200, 'pending'),
    ],
  }),
  // `seven` seen by the one who paid somebody the pairing does not name, and by the one who has to confirm that
  waiting: () => unmatched({ ming: 'me', me: 'ming' }),
  waited: () => unmatched({ hao: 'me', me: 'hao' }),
  // somebody owes me, and what I sent somebody else is not confirmed yet
  owed: () => ({
    trip: { name: '有人欠我' },
    rows: [spend(-2, '民宿', 1000, 'me', { currency: 'TWD', shares: { mei: 1000 } }), repay(0, 'me', 'ming', 300, 'pending')],
  }),
  // somebody with a very long name, whom I paid in part and who pays somebody else
  names: () => ({
    trip: { name: '長名字' },
    people: ['me', 'long', 'ming'],
    rows: [
      spend(-2, '民宿', 3000, 'long', { currency: 'TWD', shares: { me: 3000 } }), repay(0, 'me', 'long', 500, 'pending'),
      spend(-1, '租車', 1000, 'ming', { currency: 'TWD', shares: { long: 1000 } }),
    ],
  }),
  // 100 and ¥1,000 for three: nobody's share is a whole dollar
  thirds: () => ({
    trip: { name: '三人晚餐', ...FX, exchange_rate: 0.2187 }, people: ['me', 'mei', 'ming'],
    rows: [
      spend(-2, '晚餐', 100, 'mei', { currency: 'TWD', shares: { mei: 33.34, me: 33.33, ming: 33.33 } }),
      spend(-1, '門票', 1000, 'mei', { shares: { mei: 334, me: 333, ming: 333 } }),
    ],
  }),
  // the list instead of one ledger, in the order the database gives it
  shelf: () => ({
    trip: {},
    all: [
      ['花東單車旅行', '2027-06-01', '2027-06-07'], ['家用支出', null, null, 'household'], ['北陸跨年溫泉與雪景自由行', '2026-12-30', '2027-01-03'],
      ['一日健行', '2026-06-01', '2026-06-01'], ['沖繩自由行', null, null], ['部門聚餐', null, '2027-06-07', 'dining'],
      ['Supercalifragilisticexpialidocious 一二三四五六七八九十一二三四五六七八九十', '2026-06-01', null, 'club'], ['元旦升旗', '2027-01-01', '2027-01-01'],
      ['除夕圍爐', '2026-12-31', '2026-12-31'], ['花東單車旅行', '2025-06-01', '2025-06-07'], ['京都賞楓', '2025-11-20', '2025-11-25'], ['墾丁', '2025-07-01', '2025-07-03'],
    ].map(([name, start_date, end_date, type = 'travel'], i) => ({ id: `s${i}`, name, type, start_date, end_date, created_by: 'me', foreign_currency: null, exchange_rate: null, members: [{ count: 4 }] })),
  }),
  years2: () => ({ trip: { name: '北陸跨年溫泉與雪景自由行', start_date: '2026-12-30', end_date: '2027-01-03', ...FX }, rows: [] }),
  day1: () => ({ trip: { name: '一日健行', start_date: '2026-06-01', end_date: '2026-06-01' }, rows: [] }),
  from: () => ({ trip: { name: '還沒回來', start_date: '2026-06-01', end_date: null }, rows: [] }),
  until: () => ({ trip: { name: '部門聚餐', start_date: null, end_date: '2027-06-07' }, rows: [] }),
  // 陳志明 and I each took over a 臨時成員 we had repaid: payer and receiver are one person now
  merged: () => ({
    trip: { name: '合併過成員' },
    rows: [
      spend(-3, '晚餐', 1000, 'mei', { currency: 'TWD', shares: { me: 1000 } }), repay(-2, 'me', 'mei', 1000),
      repay(-1, 'me', 'me', 500), repay(-1, 'ming', 'ming', 1200), repay(-1, 'me', 'me', 200, 'rejected'), repay(0, 'me', 'me', 300, 'pending'),
    ],
  }),
  done: () => ({
    trip: { name: '結清了' },
    rows: [spend(-3, '晚餐', 2000, 'mei', { currency: 'TWD', shares: { me: 1000, fen: 1000 } }), repay(-1, 'me', 'mei', 1000), repay(0, 'fen', 'mei', 1000)],
  }),
}

// ---------- In-memory Supabase: the session's email is `${ledger}-${n}@…` ----------

/** @type {Map<string, any>} */
const trips = new Map()

function answer(tripId, table, body) {
  const t = trips.get(tripId)
  const trip = { id: tripId, type: 'travel', created_by: t.creator, foreign_currency: null, exchange_rate: null, invite_token: 'x', start_date: null, end_date: null, ...t.trip }
  switch (table) {
    case 'trips': if (t.all) return t.all
      return t.list ? [{ ...trip, members: [{ count: t.people.length }] }] : trip
    case 'trip_members':
      return t.people.map(id => ({
        trip_id: tripId, user_id: id, joined_at: '2026-01-01T00:00:00Z', is_manager: false,
        profiles: { id, display_name: PEOPLE[id], offline_trip_id: id === 'fen' ? tripId : null, deleted_at: null },
      }))
    // Newest first, like the ledger page asks for; the settlement page does not care
    case 'expenses': return [...t.rows].sort((a, b) => b.paid_at.localeCompare(a.paid_at))
    case 'profiles': return { display_name: PEOPLE.me }
    case 'activity_logs': return t.rows.filter(r => r.kind === 'settlement').flatMap(r => {
      const [{ user_id: to_user, approval_status }] = r.expense_splits
      const log = (action, actor_id) => ({
        id: `${r.id}-${action}`, action: `settlement.${action}`, created_at: r.paid_at, actor_id, actor: { display_name: PEOPLE[actor_id] },
        details: { amount: r.amount, currency: r.currency, title: r.title, from_user: r.paid_by, ...(['created', 'deleted'].includes(action) && { to_user }) },
      })
      return [log('created', r.paid_by), ...(approval_status === 'approved' ? [log('confirmed', to_user)] : approval_status === 'rejected' ? [log('rejected', to_user), log('deleted', r.paid_by)] : [])]
    })
    // What waits for me, on the page 待確認還款
    case 'expense_splits': return t.rows.filter(r => r.kind === 'settlement' && r.expense_splits.some(s => s.user_id === 'me' && s.approval_status === 'pending'))
      .map(r => ({ settlement: { ...r, trip_id: tripId, trip } }))
    case 'rpc/drop_expense': t.rows = t.rows.filter(r => r.id !== body.p_expense_id); return { status: 'gone' }
    default: return []
  }
}

const api = http.createServer(async (req, res) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  const url = new URL(req.url, 'http://api'), { pathname } = url
  if (!pathname.startsWith('/rest/') && !pathname.startsWith('/auth/')) { res.writeHead(404).end(); return }
  const { email } = JSON.parse(Buffer.from(req.headers.authorization.split('.')[1], 'base64url'))
  const result = pathname.startsWith('/auth/') ? { id: 'me', aud: 'authenticated', role: 'authenticated', email }
    : restAnswer(url, table => answer(email.split('@')[0], table, raw ? JSON.parse(raw) : {}), trips.get(email.split('@')[0]).hiding, raw ? JSON.parse(raw) : {})
  res.writeHead(200, { 'content-type': 'application/json', ...countOf(result) }).end(JSON.stringify(result))
})

function sessionCookie(tripId) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  const exp = Math.floor(Date.now() / 1000) + 86_400
  const claims = { sub: 'me', exp, aud: 'authenticated', role: 'authenticated', email: `${tripId}@example.com` }
  return 'base64-' + encode({
    access_token: `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(claims)}.c2ln`,
    refresh_token: 'r', expires_in: 86_400, expires_at: exp, token_type: 'bearer', user: { id: 'me' },
  })
}

// ---------- Helpers ----------

/** All text twice as large from the first paint on, sizes written in px included. */
const doubleText = () => {
  const apply = () => {
    const rules = []
    const walk = list => { for (const r of list) { if (r.style?.fontSize?.endsWith('px')) rules.push(`${r.selectorText}{font-size:${parseFloat(r.style.fontSize) * 2}px!important}`); if (r.cssRules) walk(r.cssRules) } }
    for (const sheet of document.styleSheets) walk(sheet.cssRules)
    const style = document.createElement('style')
    style.textContent = `html{font-size:200%}${rules.join('')}`
    document.head.append(style)
  }
  document.addEventListener('DOMContentLoaded', apply)
}

let opened = 0
async function open(browser, ledger, { page: which = '', at, width = 390, text = 1, creator = 'me', init, timeZone = TIME_ZONE, change, now } = {}) {
  const tripId = `${ledger}-${++opened}`
  trips.set(tripId, { people: ['me', 'mei', 'ming', 'fen'], creator, hiding: newHiding(), ...LEDGERS[ledger]() })
  change?.(trips.get(tripId))
  const context = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: true, timezoneId: timeZone, reducedMotion: 'reduce', serviceWorkers: 'block' })
  await context.addCookies([{ name: 'sb-localhost-auth-token', value: sessionCookie(tripId), domain: 'localhost', path: '/' }])
  if (init) await context.addInitScript(init)
  else await context.addInitScript(() => localStorage.setItem('push-prompt-dismissed', '1'))
  if (text === 2) await context.addInitScript(doubleText)
  const page = await context.newPage()
  if (now) await page.clock.setFixedTime(now)
  page.setDefaultTimeout(6000)
  page.problems = []
  page.on('pageerror', error => page.problems.push(error.message))
  await page.goto(`${APP}${at ?? `/trips/${tripId}${which}`}`, { timeout: 60_000 })
  await page.waitForLoadState('networkidle')
  return { page, trip: trips.get(tripId), tripId }
}

const shot = async (page, name, fullPage = false) => {
  if (!SHOTS) return
  await page.screenshot({ path: path.join(SHOTS, `${page.context().browser().browserType().name()}-${name}.png`), fullPage })
}

/** Nothing sticks out sideways, and whatever can be pressed is at least 44 × 44. */
async function checkLayout(page, name) {
  const bad = await page.evaluate(() => {
    const out = []
    const wide = document.documentElement.scrollWidth - document.documentElement.clientWidth
    if (wide > 0) out.push(`the page scrolls ${wide}px sideways`)
    const scope = document.querySelector('dialog[open], [role=dialog]') ?? document
    const seen = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' && !el.closest('.sr-only')
    for (const el of scope.querySelectorAll('a, button, summary')) {
      if (!seen(el)) continue
      const { width, height } = el.getBoundingClientRect()
      if (width < 43.9 || height < 43.9) out.push(`${el.textContent.trim().slice(0, 12)} is ${Math.round(width)}×${Math.round(height)}`)
    }
    for (const el of scope.querySelectorAll('*')) {
      if (!seen(el) || el.closest('[data-day]') || el.closest('svg')) continue
      const r = el.getBoundingClientRect()
      if (r.width > 0 && (r.left < -0.5 || r.right > innerWidth + 0.5)) out.push(`${el.tagName} ${el.textContent.trim().slice(0, 12)} sticks out`)
      // text wider than its own box runs into its neighbour
      if (el.children.length === 0 && el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0 && !['auto', 'scroll'].includes(getComputedStyle(el).overflowX) && getComputedStyle(el).display !== 'inline') out.push(`${el.tagName} ${el.textContent.trim().slice(0, 12)} overflows`)
    }
    // half a number on the next line reads as another number
    const walker = document.createTreeWalker(scope.nodeType === 9 ? document.body : scope, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.parentElement || !seen(node.parentElement)) continue
      for (const { 0: amount, index } of node.data.matchAll(/(NT\$|¥)?\d{1,3}(,\d{3})+(\.\d+)?/g)) {
        const range = document.createRange()
        range.setStart(node, index); range.setEnd(node, index + amount.length)
        if (new Set([...range.getClientRects()].map(r => Math.round(r.top))).size > 1) out.push(`${amount} is broken in two`)
      }
    }
    return out
  })
  check(bad.length === 0, `${name}: ${[...new Set(bad)].slice(0, 4).join('; ')}`)
}

const rail = page => page.getByRole('group', { name: /選一天看明細/ })
const bar = (page, offset) => page.locator(`[data-day="${day(offset)}"]`)
const picked = page => page.locator('[data-day][aria-pressed=true]').getAttribute('data-day')
const groupsOf = page => page.locator('[data-group]').evaluateAll(all => all.map(el => el.dataset.group))
const railAt = page => rail(page).evaluate(el => Math.round(el.scrollLeft))
const textOf = async page => (await page.locator('main').innerText()).replace(/\s+/g, ' ')

// ---------- Tests ----------

const TESTS = {
  async 'five days: fills the row, first expense in the first screen'(browser) {
    const { page } = await open(browser, 'five')
    await shot(page, 'five')
    const top = await page.locator('[data-expense]').first().evaluate(el => el.getBoundingClientRect().top)
    check(top <= 520, `the first expense starts at ${top}px`)
    console.log(`     first expense at ${Math.round(top)}px`)
    check(await rail(page).evaluate(el => el.scrollWidth <= el.clientWidth), 'nothing to scroll')
    check(await page.getByText('左右滑').count() === 0, 'no hint without scrolling')
    const text = await textOf(page)
    for (const words of ['你要給張小美', 'NT$2,000', '合計 ¥60,000', `${short(-2)} 最高`, '¥30,000', '4 人含 1 位臨時成員', '1 日圓 = NT$0.2']) check(text.includes(words), `missing ${words} in ${text}`)
    check(await picked(page) === day(0), 'today is picked')
    check((await groupsOf(page)).join() === [0, -1, -2, -3, -4].map(day).join(), 'newest first')
    check(await page.locator('[data-peak]').getAttribute('data-day') === day(-2), 'the peak bar')
  },

  async 'whole dollars: asked, prefilled, waiting, settled, from both sides'(browser) {
    const asked = 106 // 33.33 + 72.83
    const pay = (status, currency = 'TWD') => ['me', 'ming'].map(from => repay(0, from, 'mei', currency === 'TWD' ? asked : Math.round(asked / 0.2187), status, currency))
    const swap = trip => { // the same ledger, seen by the one who paid
      const id = who => ({ me: 'mei', mei: 'me' })[who] ?? who
      for (const r of trip.rows) {
        r.paid_by = id(r.paid_by)
        for (const share of r.expense_splits) share.user_id = id(share.user_id)
      }
    }
    for (const [phase, rows, words] of [
      ['1-before', [], { payer: `你要給張小美 NT$${asked}`, receiver: `2 人要給你 NT$${asked * 2}` }],
      ['2-pending', pay('pending'), { payer: '等對方確認', receiver: '等你確認' }],
      ['3-settled', pay('approved'), { payer: '你已結清', receiver: '你已結清' }],
      ['3-settled-yen', pay('approved', 'JPY'), { payer: '你已結清', receiver: '你已結清' }],
    ]) {
      for (const side of ['payer', 'receiver']) {
        const change = trip => { trip.rows.push(...structuredClone(rows)); if (side === 'receiver') swap(trip) }
        const ledger = (await open(browser, 'thirds', { change })).page
        await shot(ledger, `whole-${phase}-${side}-ledger`)
        const line = (await ledger.locator('a[href$="/balance"]').first().innerText()).replace(/\s+/g, ' ')
        check(line.includes(words[side]) && !/\d\.\d/.test(line), `${phase} ${side}: ${line}`)

        const { page } = await open(browser, 'thirds', { change, page: '/balance' })
        await shot(page, `whole-${phase}-${side}-balance`, true)
        await checkLayout(page, phase)
        const text = await textOf(page)
        check(text.includes('大家都結清了') === phase.startsWith('3'), `${phase} ${side}: ${text}`)
        check(!phase.startsWith('1') && !phase.startsWith('2') || !/NT\$\s?[\d,]*\.\d/.test(text), `${phase} ${side} shows cents: ${text}`)
        if (phase.startsWith('3')) check(text.includes('零頭'), `${phase} ${side}: the cents left are not mentioned`)
        if (phase === '1-before' && side === 'payer') {
          await page.getByRole('button', { name: '記錄我已付款' }).click()
          check(await page.inputValue('#settle-amount') === String(asked), 'the form starts with the whole amount')
          await shot(page, 'whole-1-before-payer-form')
        }
        await page.context().close()
        await ledger.context().close()
      }
    }
  },

  async 'a repayment to oneself after a merge: explained everywhere, and nothing waits for it'(browser) {
    const became = '合併成員後變成自己還自己'
    const says = async (page, name, words) => {
      const text = await textOf(page)
      for (const w of words) check(text.includes(w), `${name}: missing ${w} in ${text}`)
      check(!/你還給你|你 已還給 你|你已付給你|林小華 表示已還你|(林小華|陳志明) 記錄了還款 NT\$[\d,]+ 給 \1/.test(text), `${name}: ${text}`)
      await checkLayout(page, name)
    }
    const { page } = await open(browser, 'merged')
    await page.getByText('已處理 4 筆').click()
    await shot(page, 'merged-1-ledger', true)
    await says(page, 'ledger', ['你已結清', '有 1 筆自己還自己的還款等你確認，不影響欠款', '你還給自己', '陳志明還給自己', `${became}，不影響欠款`, `${became}，確不確認都不影響欠款`, '你還給張小美'])
    await page.getByRole('button', { name: /你還給自己.*300/ }).click()
    await shot(page, 'merged-2-details')
    check((await page.getByRole('dialog').innerText()).includes(`${became}，確不確認都不影響欠款`), 'the details')
    await checkLayout(page, 'details')

    const { page: balance } = await open(browser, 'merged', { page: '/balance' })
    await shot(balance, 'merged-3-balance', true)
    await says(balance, 'balance', ['大家都結清了', '這本帳沒有未付的款項。', '有 1 筆自己還自己的還款等你確認，不影響欠款。', '查看並處理'])
    await balance.getByText('金額怎麼算？').click()
    await balance.getByText('查看付款紀錄').click()
    await shot(balance, 'merged-4-payments', true)
    await says(balance, 'payments', ['你 還給自己 NT$500，已確認', '你 還給自己 NT$300，等你確認', '陳志明 還給自己 NT$1,200，已確認', '你 已還給 張小美'])

    const { page: activity } = await open(browser, 'merged', { page: '/activity' })
    await shot(activity, 'merged-5-activity', true)
    const log = await textOf(activity)
    for (const verb of ['記錄', '確認', '拒絕', '刪除']) check(log.includes(`林小華 ${verb}了一筆還款 NT$${verb === '確認' ? 500 : 200}，${became}，不影響欠款`), `activity ${verb}: ${log}`)

    const { page: review } = await open(browser, 'merged', { at: '/review' })
    await shot(review, 'merged-6-review')
    const waiting = await textOf(review)
    check(waiting.includes(`${became}，確不確認都不影響欠款`) && !waiting.includes('表示已還你'), `review: ${waiting}`)
    for (const name of ['拒絕', '確認收款']) check(await review.getByRole('button', { name }).isEnabled(), `${name} can be pressed`)

    // I still owe somebody: pay now, nobody has to confirm first
    const owes = trip => { trip.rows = trip.rows.filter(r => r.expense_splits[0].user_id !== 'mei') }
    const { page: owing } = await open(browser, 'merged', { page: '/balance', change: owes })
    await shot(owing, 'merged-7-owing', true)
    const asked = await textOf(owing)
    check(/要給 (美 )?張小美 .*記錄我已付款/.test(asked) && !/等確認|待確認|先等/.test(asked), `owing: ${asked}`)
    // A real one still waits, for the right person
    const real = trip => { owes(trip); trip.rows.push(repay(0, 'me', 'ming', 400, 'pending')) }
    const { page: both } = await open(browser, 'merged', { page: '/balance', change: real })
    await shot(both, 'merged-8-real', true)
    check((await textOf(both)).includes('你付給陳志明的錢還在等確認'), `a real one: ${await textOf(both)}`)
  },

  async 'while a repayment waits: what I am owed stays in sight, and the form says to wait'(browser) {
    const { page: owed } = await open(browser, 'owed')
    await shot(owed, 'wait-1-owed')
    const forms = []
    for (const [ledger, hint] of [['waiting', true], ['five', false]]) {
      const { page } = await open(browser, ledger, { page: '/balance' })
      await page.getByRole('button', { name: '記錄我已付款' }).first().click()
      await shot(page, `wait-2-form-${ledger}`)
      forms.push([page.getByRole('dialog'), hint])
    }

    const line = (await owed.locator('a[href$="/balance"]').first().innerText()).replace(/\s+/g, ' ')
    check(/張小美要給你 NT\$1,000 已付給陳志明，等對方確認 NT\$300 確認後會重新計算/.test(line), line)
    for (const [form, hint] of forms) {
      const words = await form.innerText()
      check(words.includes('先等許家豪確認，再看這筆要不要付。現在付可能會多付。') === hint, words)
      check(hint || !/先等|多付/.test(words), words)
      check(await form.evaluate(el => el.scrollWidth <= el.clientWidth), 'the form scrolls sideways')
      check(await form.locator('button[type=submit]').isEnabled(), 'it only reminds')
    }
  },

  async 'thirty days: today at the right edge, half a bar at the left'(browser) {
    const { page } = await open(browser, 'month')
    await shot(page, 'month')
    check(await page.getByText('左右滑').count() === 1, 'the hint')
    const edge = await page.evaluate(today => {
      const el = document.querySelector('[data-day]').parentElement
      const box = el.getBoundingClientRect()
      const bars = [...el.children].map(b => b.getBoundingClientRect())
      const at = document.querySelector(`[data-day="${today}"]`).getBoundingClientRect()
      const cut = bars.find(b => b.left < box.left - 1 && b.right > box.left + 1)
      return { today: box.right - at.right, cut: cut && (cut.right - box.left) / cut.width, equal: Math.max(...bars.map(b => b.width)) - Math.min(...bars.map(b => b.width)) }
    }, day(0))
    check(Math.abs(edge.today) <= 1.5, `today is ${edge.today}px from the right edge`)
    check(edge.cut > 0.35 && edge.cut < 0.65, `cut bar shows ${edge.cut}`)
    check(edge.equal < 1, 'bars are equally wide')
  },

  async 'scrolling looks around, it does not pick'(browser) {
    const { page } = await open(browser, 'month')
    const before = [await picked(page), (await groupsOf(page)).join()]
    await rail(page).evaluate(el => { el.scrollLeft = 0 })
    await page.waitForTimeout(300)
    await shot(page, 'start')
    check(await railAt(page) === 0, 'it stays where it was scrolled to')
    check(before.join('|') === [await picked(page), (await groupsOf(page)).join()].join('|'), 'the day changed by scrolling')
  },

  async 'the peak: scrolls there, first and open'(browser) {
    const { page } = await open(browser, 'month')
    await page.getByRole('button', { name: new RegExp(`${short(-11)} 最高`) }).click()
    await page.waitForTimeout(400)
    await shot(page, 'peak')
    check(await picked(page) === day(-11), 'picked')
    check((await groupsOf(page))[0] === day(-11), 'its details come first')
    check(await page.locator(`[data-group="${day(-11)}"] [data-expense]`).count() === 1, 'and open')
    const seen = await bar(page, -11).evaluate(el => { const a = el.getBoundingClientRect(); const b = el.parentElement.getBoundingClientRect(); return a.left >= b.left - 1 && a.right <= b.right + 1 })
    check(seen, 'the bar is in view')
  },

  async 'a bar: first and open, the others newest first'(browser) {
    const { page } = await open(browser, 'five')
    await bar(page, -3).click()
    check(await picked(page) === day(-3), 'picked')
    check((await groupsOf(page)).join() === [-3, 0, -1, -2, -4].map(day).join(), (await groupsOf(page)).join())
    check(await page.locator(`[data-group="${day(-3)}"] [data-expense]`).count() === 1, 'open')
    check(await page.locator('[data-peak]').getAttribute('data-day') === day(-2), 'the dark bar is still the peak')
  },

  async 'keyboard: arrows move, Enter picks'(browser) {
    // Fixed days: only a bar of another year has the year in its name
    for (const [today, target, name] of [['2026-06-15', '2026-06-06', '6/6（六），¥4,000'], ['2026-01-05', '2025-12-27', '2025/12/27（六），¥4,000']]) {
      const days = Math.round((Date.parse(today) - Date.parse(day(0))) / 86_400_000)
      const moved = at => new Date(Date.parse(at) + days * 86_400_000).toISOString()
      const change = ({ trip, rows }) => {
        for (const key of ['start_date', 'end_date']) trip[key] = moved(trip[key]).slice(0, 10)
        for (const row of rows) row.paid_at = moved(row.paid_at)
      }
      const { page } = await open(browser, 'month', { change, now: `${today}T12:00:00+08:00` })
      const onDay = date => page.locator(`[data-day="${date}"]`)
      await onDay(today).focus()
      for (let i = 0; i < 9; i++) await page.keyboard.press('ArrowLeft')
      check(await page.evaluate(() => document.activeElement.dataset.day) === target, `${today}: the focus moved`)
      check(await picked(page) === today, `${today}: moving does not pick`)
      await page.keyboard.press('Enter')
      check(await picked(page) === target, `${today}: Enter picks`)
      check(await page.locator('[data-day][tabindex="0"]').count() === 1, `${today}: one tab stop`)
      const label = await onDay(target).getAttribute('aria-label')
      check(label === name, `${today}: the bar is called ${label}`)
    }
  },

  async 'details and back, settlement page and back: same day, same place'(browser) {
    const { page } = await open(browser, 'month')
    await rail(page).evaluate(el => { el.scrollLeft = 200 })
    await page.waitForTimeout(200)
    const target = await page.evaluate(() => { const el = document.querySelector('[data-day]').parentElement.getBoundingClientRect(); return [...document.querySelectorAll('[data-day]')].find(b => b.getBoundingClientRect().left > el.left + 60).dataset.day })
    await page.locator(`[data-day="${target}"]`).click()
    await page.waitForTimeout(200)
    const at = await railAt(page)
    await page.locator('[data-expense]').first().click()
    await page.getByRole('dialog').getByRole('button', { name: '關閉' }).click()
    check(await picked(page) === target && Math.abs(await railAt(page) - at) <= 1, 'after the details')
    await page.waitForFunction(() => document.activeElement.hasAttribute('data-expense'))
    await page.getByRole('link', { name: /看結算/ }).click()
    await page.getByRole('link', { name: '返回帳本' }).click()
    await rail(page).waitFor()
    await page.waitForTimeout(300)
    check(await picked(page) === target, 'after the settlement page')
    check(Math.abs(await railAt(page) - at) <= 2, `the chart moved from ${at} to ${await railAt(page)}`)
    await page.reload()
    await page.waitForLoadState('networkidle')
    check(await picked(page) === target && Math.abs(await railAt(page) - at) <= 2, 'after a reload')
  },

  async 'opened from the list it starts afresh'(browser) {
    const { page, trip } = await open(browser, 'five')
    await bar(page, -3).click()
    trip.list = true
    await page.getByRole('link', { name: '帳本', exact: true }).click()
    await page.getByRole('heading', { name: '我的帳本' }).waitFor()
    await page.waitForLoadState('networkidle')
    trip.list = false
    await page.getByRole('link', { name: /東京五日遊/ }).click()
    await rail(page).waitFor()
    await page.waitForTimeout(300)
    check(await picked(page) === day(0), 'today again')
  },

  async 'somebody else changes the ledger: day and place stay'(browser) {
    const { page, trip } = await open(browser, 'month', { change: t => { t.trip.end_date = day(-1); t.rows.pop() } })
    check(await picked(page) === day(-11), 'over: the most expensive day')
    await rail(page).evaluate(el => { el.scrollLeft = 300 })
    await page.waitForTimeout(200)
    const leftmost = () => // [day, px]
       page.evaluate(() => { const el = document.querySelector('[data-day]').parentElement.getBoundingClientRect(); const b = [...document.querySelectorAll('[data-day]')].find(x => x.getBoundingClientRect().right > el.left + 2); return [b.dataset.day, b.getBoundingClientRect().left - el.left] })
    const place = await leftmost()
    // booked long before the trip: a new bar on the left, and a new peak
    trip.rows.push(spend(-40, '機票', 90000, 'mei'))
    await refresh(page)
    await page.getByText(`${short(-40)} 最高`).waitFor()
    check(await picked(page) === day(-11), 'the picked day')
    const now = await leftmost()
    check(now[0] === place[0] && Math.abs(now[1] - place[1]) <= 2, `the chart: ${place} became ${now}`)
    // even when the picked day loses its only expense
    trip.rows = trip.rows.filter(r => r.amount !== 30000)
    await refresh(page)
    await page.getByText('這天沒有費用').waitFor()
    check(await picked(page) === day(-11), 'still the picked day')
  },

  async 'before the trip: the first day with an expense'(browser) {
    const { page } = await open(browser, 'future')
    await shot(page, 'future')
    check(await picked(page) === day(-1), await picked(page))
  },

  async 'after the trip: the most expensive day'(browser) {
    const { page } = await open(browser, 'ended')
    check(await picked(page) === day(-7), await picked(page))
  },

  async 'no expenses yet: no peak, nothing claimed'(browser) {
    const { page } = await open(browser, 'zero')
    await shot(page, 'zero')
    check(!(await textOf(page)).includes('最高'), 'no peak')
    await page.getByText('還沒有費用，點「記一筆」開始').waitFor()
  },

  async 'a date typed wrong: quick, and says so'(browser) {
    const started = Date.now()
    const { page } = await open(browser, 'years')
    check(await page.locator('[data-day]').count() === 5, 'only days with spending')
    await page.getByText('日期範圍超過一年').waitFor()
    check(Date.now() - started < 8000, 'slow')
    const other = await open(browser, 'backwards')
    check(await other.page.locator('[data-day]').count() === 5, 'only days with spending')
    await other.page.getByText('結束日期在開始日期之前').waitFor()
  },

  async 'days follow the time zone of the phone'(browser) {
    const { page } = await open(browser, 'ended', { timeZone: 'America/Los_Angeles', change: t => { t.rows = [spend(-7, '台灣早上', 900, 'me', { time: '08:00' }), spend(-6, '台灣晚上', 100, 'me', { time: '23:30' })] } })
    check(await page.locator('[data-peak]').getAttribute('data-day') === day(-8), 'the bar')
    check(await page.locator(`[data-group="${day(-8)}"]`).count() === 1, 'the list')
  },

  async 'without dates: no chart, every expense in order'(browser) {
    const { page } = await open(browser, 'plain')
    await shot(page, 'plain')
    check(await page.locator('[data-day]').count() === 0, 'no chart')
    check((await page.locator('[data-expense]').allInnerTexts()).map(t => t.split('\n')[0]).join() === '年末聚餐,交換禮物,場地租借,飲料', 'newest first')
    check((await textOf(page)).includes('2 人要給你') || (await textOf(page)).includes('要給你'), 'what I get')
  },

  async 'refused before: listed, marked, counted nowhere'(browser) {
    const { page } = await open(browser, 'mixed')
    await shot(page, 'mixed', true)
    const text = await textOf(page)
    check(text.includes('以前被拒絕的') && text.includes('曾被拒絕，不計入') && text.includes('3 筆，1 筆不計入'), text)
    // 98,765,432 × 0.2 + 1,234.5 + 200
    check(text.includes('合計 約 NT$19,754,520.90'), 'the total')
    check(text.includes('約 NT$1,434.50'), 'the day')
    check(await bar(page, 0).getAttribute('aria-label').then(l => l.includes('約 NT$1,434.50')), 'the bar')
  },

  async 'repayments have a list of their own, pending ones in sight'(browser) {
    const { page } = await open(browser, 'paid', { change: t => t.rows.push(repay(0, 'me', 'ming', 60, 'pending')) })
    await shot(page, 'repayments', true)
    const section = page.getByRole('region', { name: /還款紀錄/ })
    await section.getByText('王淑芬還給張小美').waitFor()
    await section.getByText('等張小美確認').waitFor()
    check(!(await section.getByText('你還給張小美').isVisible()), 'handled ones are folded')
    check(!(await page.locator('[data-group]').allInnerTexts()).join().includes('還給'), 'not between the expenses')
    check((await textOf(page)).includes('已付給陳志明，等對方確認'), 'the line on top names who has to confirm')
  },

  async 'edit and delete are in the details, for my own records only'(browser) {
    const { page, trip } = await open(browser, 'five', { change: t => { t.rows.at(-1).created_by = 'ming' } })
    const dialog = page.getByRole('dialog')
    await page.getByRole('button', { name: /機場快線/ }).click()
    check(await dialog.getByRole('button', { name: /編輯|刪除/ }).count() === 0, 'not mine')
    await dialog.getByRole('button', { name: '關閉' }).click()
    await page.getByRole('button', { name: /築地市場早餐/ }).click()
    await checkLayout(page, 'details')
    await shot(page, 'details')
    await dialog.getByRole('button', { name: '編輯費用' }).click()
    check(await page.inputValue('#ef-title') === '築地市場早餐', 'the form is filled in')
    await dialog.getByRole('button', { name: '取消' }).click()
    await page.getByRole('button', { name: /築地市場早餐/ }).click()
    // Pressed by accident: 取消 keeps it
    const asked = []
    const answer = accept => page.once('dialog', box => { asked.push(box.message()); return accept ? box.accept() : box.dismiss() })
    answer(false)
    await dialog.getByRole('button', { name: '刪除費用' }).click()
    await page.waitForTimeout(300)
    check(await dialog.isVisible() && trip.rows.length === 6, 'cancelled, nothing is deleted')
    answer(true)
    await dialog.getByRole('button', { name: '刪除費用' }).click()
    await page.getByRole('button', { name: /築地市場早餐/ }).waitFor({ state: 'detached' })
    check(await dialog.count() === 0 && trip.rows.length === 5, 'deleted')
    check(asked.length === 2 && asked.every(text => text.includes('確定要刪除這筆費用')), asked.join())
  },

  async 'settings: only what this person may do, deleting last'(browser) {
    const { page } = await open(browser, 'five')
    const dialog = page.getByRole('dialog')
    await page.getByRole('button', { name: '設定', exact: true }).click()
    await dialog.waitFor()
    await checkLayout(page, 'settings')
    await shot(page, 'settings')
    const buttons = (await dialog.getByRole('button').allInnerTexts()).filter(Boolean)
    check(buttons.slice(-3).join() === '更新匯率,設定管理者,刪除帳本' && buttons.includes('儲存名稱和日期'), buttons.join())
    await dialog.getByRole('button', { name: '設定管理者' }).click()
    await dialog.getByRole('heading', { name: '設定管理者' }).waitFor()
    const other = await open(browser, 'five', { creator: 'mei' })
    await other.page.getByRole('button', { name: '設定', exact: true }).click()
    const allowed = (await other.page.getByRole('dialog').getByRole('button').allInnerTexts()).join()
    check(allowed === '關閉,更新匯率,檢舉這本帳本的名稱', allowed)
    await other.page.context().close()
  },

  async 'blocked, then reported: the name goes, no amount moves, and it all comes back'(browser) {
    // 兩晚住宿 is written by 小美, whom I owe
    const { page } = await open(browser, 'five', { change: trip => { trip.rows[2].created_by = 'mei' } })
    const ledger = page.url(), dialog = page.getByRole('dialog')
    const amounts = text => text.match(/(NT\$|¥) ?[\d,.]+/g).join()
    const go = async url => { await page.goto(url); await page.waitForLoadState('networkidle'); return textOf(page) }
    const openMei = async () => {
      await page.getByRole('button', { name: /^4 人/ }).click()
      await dialog.getByRole('button', { name: /張小美/ }).click()
    }
    // Only today is open at first, and 兩晚住宿 is of another day
    const withItsDay = async () => {
      await bar(page, -2).click()
      await page.locator(`[data-group="${day(-2)}"] [data-expense]`).waitFor()
      return textOf(page)
    }
    const goLedger = async () => { await go(ledger); return withItsDay() }
    const before = await withItsDay()
    check(before.includes('你要給張小美') && before.includes('兩晚住宿'), before)

    await openMei()
    await dialog.getByRole('button', { name: '封鎖這位成員' }).click()
    check((await dialog.innerText()).includes('金額不會變'), 'says first what it does')
    await shot(page, 'block-asking')
    await dialog.getByRole('button', { name: '確定封鎖' }).click()
    await dialog.waitFor({ state: 'detached' })
    await page.getByText('已封鎖的成員 mei').first().waitFor()
    await shot(page, 'blocked', true)
    for (const seen of [await withItsDay(), await goLedger()]) {
      check(!/張小美|兩晚住宿/.test(seen) && seen.includes('你要給已封鎖的成員 mei') && seen.includes('已收起的費用'), seen)
      check(amounts(seen) === amounts(before), `amounts: ${amounts(seen)}, before ${amounts(before)}`)
    }
    await page.getByRole('button', { name: /已收起的費用/ }).click()
    await dialog.getByRole('button', { name: /^看原文/ }).click()
    await dialog.getByText('兩晚住宿').waitFor()
    await shot(page, 'blocked-original')

    const settings = await go(`${APP}/settings`)
    check(settings.includes('已封鎖的成員 mei') && !settings.includes('張小美'), settings)
    await shot(page, 'blocked-settings', true)
    await page.getByRole('button', { name: /^解除封鎖/ }).click()
    await page.getByText('沒有封鎖任何人。').waitFor()
    const unblocked = await goLedger()
    check(unblocked === before, `unblocked: ${unblocked}`)

    await openMei()
    await dialog.getByRole('button', { name: '檢舉這位成員' }).click()
    await dialog.getByRole('button', { name: '送出檢舉' }).click()
    await dialog.getByText('已收到檢舉').waitFor()
    await dialog.getByRole('heading', { name: '已檢舉的成員 mei' }).waitFor()
    await shot(page, 'reported')
    // Of whom was only reported the name goes, not what they wrote
    const reported = await goLedger()
    check(!reported.includes('張小美') && reported.includes('你要給已檢舉的成員 mei') && reported.includes('兩晚住宿'), reported)
    check(amounts(reported) === amounts(before), `amounts: ${amounts(reported)}`)
    check((await go(`${APP}/settings`)).includes('檢舉後收起了 1 筆'), 'the settings say how many')
    await page.getByRole('button', { name: '全部不再收起' }).click()
    await page.getByRole('button', { name: '確定不再收起' }).click()
    await page.getByText('檢舉後收起了').waitFor({ state: 'detached' })
    const shown = await goLedger()
    check(shown === before, `shown again: ${shown}`)
  },

  async '記一筆 stays clear of the last row, the notice and the dialogs'(browser) {
    const { page } = await open(browser, 'month', { init: () => {
      Object.defineProperty(Notification, 'permission', { get: () => 'default' })
      if (!window.PushManager) window.PushManager = class {}
    } })
    const dock = page.locator('[data-dock]')
    const notice = page.locator('[data-notification-prompt]')
    await notice.waitFor()
    await shot(page, 'notice')
    const above = await notice.evaluate(el => el.getBoundingClientRect().bottom <= document.querySelector('[data-dock]').getBoundingClientRect().top + 0.5)
    check(above, 'the notice is above it')
    await page.getByRole('button', { name: '記一筆' }).click()
    await page.getByRole('dialog').waitFor()
    check(!(await notice.isVisible()), 'the notice is not over a dialog')
    await page.getByRole('dialog').getByRole('button', { name: '取消' }).click()
    await notice.getByRole('button', { name: '稍後' }).click()
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
    const last = await page.locator('main [data-group]').last().evaluate(el => el.getBoundingClientRect().bottom)
    const top = await dock.evaluate(el => el.getBoundingClientRect().top)
    check(last <= top, `the last row ends at ${last}, the bar starts at ${top}`)
    await page.getByRole('button', { name: '記一筆' }).click()
    await page.getByRole('dialog').waitFor()
    check(!(await dock.isVisible()), 'gone while a dialog is open')
    await page.getByRole('dialog').getByRole('button', { name: '取消' }).click()
    check(await dock.isVisible(), 'back again')
  },
}

/** Each notice that shares the bottom of the screen with 記一筆, on the ledger page and the settlement page */
const NOTICES = {
  push: { words: '開啟通知' },
  offer: { words: '有新版本', version: [{ json: { version: 'other' } }] },
  stale: { words: '資料可能不是最新', version: [{ status: 500 }] },
  // no answer first, then a new version that was put off
  outdated: { words: '有新版本，資料可能不是最新', version: [{ status: 500 }, { json: { version: 'other' } }] },
}
for (const [kind, { words, version = [] }] of Object.entries(NOTICES)) {
  for (const size of [{ width: 390 }, { width: 320 }, { width: 390, text: 2 }, { width: 320, text: 2 }]) {
    for (const which of ['', '/balance']) {
      const name = `notice-${kind}${which.replace('/', '-')}-${size.width}${size.text ? '-text200' : ''}`
      TESTS[name] = async browser => {
        const { page, trip } = await open(browser, 'month', { ...size, page: which, change: t => { t.trip.end_date = day(-1); t.rows.pop() }, ...(kind === 'push' ? { init: () => {
          Object.defineProperty(Notification, 'permission', { get: () => 'default' })
          if (!window.PushManager) window.PushManager = class {}
        } } : {}) })
        const box = locator => locator.evaluate(el => { const { top, bottom, left, right } = el.getBoundingClientRect(); return { top, bottom, left, right } })
        const words1 = page.locator('[data-notification-prompt], [data-app-update] section').getByText(words, { exact: true })
        const bar = words1.locator('xpath=ancestor::*[self::section or contains(@class, "rounded-2xl")][1]')
        const dock = page.locator('[data-dock]')
        if (!which) { await rail(page).evaluate(el => { el.scrollLeft = 300 }); await page.waitForTimeout(200) }
        const state = async () => (which ? '' : String([await picked(page), await rail(page).evaluate(el => el.scrollLeft)]))
        const before = await state()

        for (const answer of version) {
          await page.unroute('**/version')
          await page.route('**/version', route => route.fulfill(answer))
          if (kind === 'outdated' && answer.json) {
            // Unless its own retry was faster
            await page.getByRole('button', { name: '再試一次' }).click({ timeout: 2000 }).catch(() => {})
          } else await refresh(page)
          if (kind === 'outdated' && answer.json) await page.getByRole('button', { name: '先不更新' }).click()
          else if (kind === 'outdated') await page.getByRole('button', { name: '再試一次' }).waitFor()
        }
        await words1.waitFor({ timeout: 8000 })
        await page.waitForTimeout(100)
        await shot(page, name)

        // Readable: not squeezed into a column of single characters
        const { width, em } = await words1.evaluate(el => ({ width: el.getBoundingClientRect().width, em: parseFloat(getComputedStyle(el).fontSize) }))
        check(width >= Math.min(5, words.length) * em, `the words get ${width}px at ${em}px a character`)
        const notice = await box(bar)
        for (const button of await bar.getByRole('button').all()) {
          const inside = await box(button)
          check(inside.top >= notice.top && inside.bottom <= notice.bottom && inside.right <= notice.right && inside.left >= notice.left, 'a button sticks out of the notice')
          const word = await box(words1)
          check(inside.top >= word.bottom - 0.5 || inside.left >= word.right - 0.5, 'a button lies over the words')
        }
        const tops = await bar.getByRole('button').evaluateAll(all => all.map(el => { const r = el.getBoundingClientRect(); return (r.top + r.bottom) / 2 }))
        check(tops.every(top => Math.abs(top - tops[0]) < 2), 'the buttons are not in one row')
        if (!which) check(await dock.isVisible() && notice.bottom <= (await box(dock)).top + 0.5, 'the notice lies over 記一筆')
        check(notice.top >= 0, 'the notice is taller than the screen')
        await checkLayout(page, kind)

        if (kind !== 'push') { // that one is answered once and gone
          await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
          const end = await page.locator(which ? 'main details' : 'main [data-group]').last().evaluate(el => el.getBoundingClientRect().bottom)
          check(end <= (await box(bar)).top + 0.5, `the last row ends at ${end}, the notice starts at ${(await box(bar)).top}`)
        }
        if (kind === 'stale') {
          trip.rows.find(r => r.amount === 30000).title = '別人改過'
          await page.unroute('**/version')
          await page.getByRole('button', { name: '再試一次' }).click()
          await words1.waitFor({ state: 'detached' })
          await page.getByText('別人改過').first().waitFor({ state: 'attached' })
        }
        check(await state() === before, `${before} became ${await state()}`)

        // A form covers the notice, keeps what is typed, and says itself when amounts may be old
        await page.getByRole('button', { name: which ? '記錄我已付款' : '記一筆' }).first().click()
        const dialog = page.getByRole('dialog')
        await dialog.waitFor()
        check(!(await dock.isVisible()) && !(await words1.isVisible()), 'nothing lies over the form')
        if (kind !== 'outdated') return
        const field = which ? '#settle-amount' : '#ef-title'
        await page.fill(field, '777')
        await dialog.getByText('有新版本，金額可能不是最新，關閉後按更新').waitFor()
        await refresh(page)
        await page.waitForTimeout(500)
        check(await page.inputValue(field) === '777', 'what was typed is gone')
        await shot(page, `${name}-form`)
      }
    }
  }
}

/** What Realtime does, without a socket: coming back to the app after a while */
async function refresh(page) {
  await page.evaluate(() => {
    const now = Date.now
    window.later = (window.later ?? 0) + 60_000
    Date.now = () => now() + window.later
    window.dispatchEvent(new Event('focus'))
    Date.now = now
  })
}

const SIZES = [{ width: 390 }, { width: 320 }, { width: 390, text: 2 }, { width: 320, text: 2 }]
const sizeName = size => `${size.width}${size.text ? '-text200' : ''}`
for (const size of SIZES) {
  TESTS[`by year: the list, scrolled through, ${sizeName(size)}`] = async browser => {
    const { page } = await open(browser, 'shelf', { ...size, at: '/trips' })
    const name = `years-list-${sizeName(size)}`
    await shot(page, name)
    await shot(page, `${name}-all`, true)
    check((await page.getByRole('heading', { level: 2 }).allInnerTexts()).join() === '2027 年,2026 年,2025 年,沒有日期', `headings: ${await page.getByRole('heading', { level: 2 }).allInnerTexts()}`)
    const text = await textOf(page)
    for (const words of ['花東單車旅行 6/1 至 6/7 ·', '北陸跨年溫泉與雪景自由行 12/30 至 2027 年 1/3 ·', '一日健行 6/1 ·', '部門聚餐 至 6/7 ·', '6/1 起 ·', '元旦升旗 1/1 ·', '除夕圍爐 12/31 ·', '家用支出 長期 ·', '沖繩自由行 未設定日期 ·']) check(text.includes(words), `missing ${words} in ${text}`)
    const bad = await page.evaluate(() => {
      const out = []
      if (document.documentElement.scrollWidth > innerWidth) out.push('the page scrolls sideways')
      for (const el of document.querySelectorAll('main > div *')) {
        const r = el.getBoundingClientRect()
        if (!el.closest('svg') && r.width > 0 && (r.left < -0.5 || r.right > innerWidth + 0.5)) out.push(`${el.tagName} ${el.textContent.slice(0, 12)} sticks out`)
        if (!el.children.length && el.clientWidth && el.scrollWidth > el.clientWidth + 1) out.push(`${el.textContent.slice(0, 12)} is cut off`)
      }
      // one line each: the title, 新帳本, the years
      const lines = el => { const range = document.createRange(); range.selectNodeContents(el); return new Set([...range.getClientRects()].filter(r => r.width).map(r => Math.round(r.top / 8))).size }
      for (const el of document.querySelectorAll('h1, h2')) if (lines(el) > 1) out.push(`${el.textContent} is on ${lines(el)} lines`)
      const add = document.querySelector('a[href="/trips/new"]')
      if (add.getBoundingClientRect().height > 2.2 * parseFloat(getComputedStyle(add).lineHeight)) out.push('新帳本 is broken')
      return out
    })
    check(!bad.length, bad.slice(0, 4).join('; '))

    // At every place: the heading of the section on screen is at the top, or is being pushed out by the next one
    const scrolled = await page.evaluate(async () => {
      const out = [], pushed = []
      for (let y = 0; y <= document.documentElement.scrollHeight - innerHeight; y += 7) {
        window.scrollTo(0, y)
        await new Promise(requestAnimationFrame)
        const section = [...document.querySelectorAll('section')].find(s => s.getBoundingClientRect().top <= 0 && s.getBoundingClientRect().bottom > 0)
        if (!section) continue
        const box = section.getBoundingClientRect(), heading = section.querySelector('h2'), at = heading.getBoundingClientRect()
        const expected = Math.min(0, box.bottom - at.height)
        if (Math.abs(at.top - expected) > 1) out.push(`at ${y} ${heading.textContent} is at ${at.top}, not ${expected}`)
        if (at.bottom > 4) for (const x of [2, innerWidth / 2, innerWidth - 2]) if (document.elementFromPoint(x, at.bottom - 3) !== heading) out.push(`at ${y} something lies over ${heading.textContent}`)
        if (at.top < -8 && at.bottom > 8) pushed.push(y)
      }
      return { out, pushed: pushed[0], end: window.scrollY }
    })
    check(!scrolled.out.length, scrolled.out.slice(0, 3).join('; '))
    check(scrolled.end > 300 && scrolled.pushed, `nothing was scrolled: ${JSON.stringify(scrolled)}`)
    await page.evaluate(y => window.scrollTo(0, y), scrolled.pushed)
    await shot(page, `${name}-pushed`)
    await page.evaluate(() => window.scrollTo(0, document.querySelectorAll('section')[1].offsetTop + 60))
    await shot(page, `${name}-scrolled`)

    // Going up with the keyboard: no ledger ends up behind the heading
    const hidden = await page.evaluate(async () => {
      const out = []
      for (const card of [...document.querySelectorAll('section a')].reverse()) {
        card.focus()
        for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame) // WebKit scrolls a little later
        const heading = card.closest('section').querySelector('h2').getBoundingClientRect(), { top } = card.getBoundingClientRect()
        if (top < heading.bottom - 0.5 || top > innerHeight) out.push(`${card.textContent} at ${top}`)
      }
      return out
    })
    check(!hidden.length, `behind the heading: ${hidden}`)
  }
  TESTS[`by year: the page of a ledger, ${sizeName(size)}`] = async browser => {
    for (const [ledger, words] of [['years2', '2026 年 12/30 至 2027 年 1/3'], ['day1', '2026 年 6/1'], ['from', '2026 年 6/1 起'], ['until', '至 2027 年 6/7']]) {
      const { page } = await open(browser, ledger, size)
      await shot(page, `years-page-${ledger}-${sizeName(size)}`)
      check((await textOf(page)).includes(words), `missing ${words} in ${await textOf(page)}`)
      await checkLayout(page, ledger)
      const [title, back] = await Promise.all([page.locator('h1').boundingBox(), page.getByRole('link', { name: '帳本', exact: true }).boundingBox()])
      const below = title.y >= back.y + back.height - 1
      check(below === (size.width === 320 || !!size.text), `the name is ${below ? 'on a line of its own' : 'between the buttons'}`)
      await page.context().close()
    }
  }
}
for (const ledger of ['five', 'month', 'plain', 'multi', 'paid', 'zero', 'mixed', 'seven', 'waiting', 'waited', 'owed', 'names', 'thirds', 'merged', 'done']) {
  for (const size of SIZES) {
    for (const which of ['', '/balance']) {
      const name = `${ledger}${which.replace('/', '-')}-${size.width}${size.text ? '-text200' : ''}`
      TESTS[`layout ${name}`] = async browser => {
        const { page } = await open(browser, ledger, { ...size, page: which })
        await shot(page, name, !!which)
        await checkLayout(page, 'page')
        await page.evaluate(() => document.querySelectorAll('main details').forEach(el => { el.open = true }))
        await checkLayout(page, 'everything open')
        if (which) await shot(page, `${name}-open`, true)
        else if (size.text) {
          if (await rail(page).count()) await rail(page).scrollIntoViewIfNeeded()
          await shot(page, `${name}-chart`)
        }
      }
    }
  }
}

// ---------- Run ----------

// Node gives up on localhost after 250 ms, too soon for a stand-in that shares this busy process
const env = { ...process.env, NODE_OPTIONS: '--network-family-autoselection-attempt-timeout=5000', NEXT_PUBLIC_SUPABASE_URL: `http://localhost:${API_PORT}`, NEXT_PUBLIC_SUPABASE_ANON_KEY: 'stand-in', NEXT_PUBLIC_SITE_URL: APP, SUPABASE_SERVICE_ROLE_KEY: '', NEXT_PUBLIC_ADSENSE_CLIENT: '', NEXT_TELEMETRY_DISABLED: '1' }
const NEXT = 'node_modules/next/dist/bin/next'
if (!process.env.SKIP_BUILD) {
  const build = spawnSync(process.execPath, [NEXT, 'build'], { env, encoding: 'utf8' })
  if (build.status !== 0) { console.error(build.stdout, build.stderr); process.exit(1) }
}
let failures = 0
let app
try {
  api.listen(API_PORT, 'localhost')
  await once(api, 'listening')
  app = endWithMe(spawn(process.execPath, [NEXT, 'start', '-p', String(APP_PORT)], { env, stdio: ['ignore', 'pipe', 'ignore'] }))
  const exited = once(app, 'exit').then(() => { throw new Error('next start exited; is the port in use?') })
  const ready = (async () => { for await (const chunk of app.stdout) if (String(chunk).includes('Ready')) return })()
  await Promise.race([ready, exited])
  exited.catch(() => {})
  app.stdout.resume()
  const jobs = ENGINES.flatMap(([engine]) => Object.keys(TESTS).filter(name => !ONLY || name.includes(ONLY)).map(name => ({ engine, name })))
  const browsers = Object.fromEntries(await Promise.all(ENGINES.map(async ([engine, type]) => [engine, await type.launch({ headless: true })])))
  // The first page starts the server up
  const first = await Object.values(browsers)[0].newContext()
  await (await first.newPage()).goto(`${APP}/login`, { timeout: 60_000 })
  await first.close()
  // A few at a time: each has a ledger and a browser context of its own
  await Promise.all(Array.from({ length: Number(process.env.WORKERS ?? 8) }, async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      const { engine, name } = job
      const contexts = []
      const browser = { newContext: async options => { const context = await browsers[engine].newContext(options); contexts.push(context); return context } }
      try {
        await TESTS[name](browser)
        console.log(`PASS ${engine} ${name}`)
      } catch (error) {
        failures++
        console.log(`FAIL ${engine} ${name}\n     ${error.message.split('\n').slice(0, 2).join(' | ').slice(0, 400)}`)
      }
      for (const context of contexts) await context.close()
    }
  }))
  await Promise.all(Object.values(browsers).map(browser => browser.close()))
} catch (error) {
  failures++
  console.error(error)
} finally {
  app?.kill()
  api.close()
  api.closeAllConnections()
}
process.exit(failures ? 1 : 0)
