/**
 * Browser test for SHARE-OFFLINE-1: no connection, a reply that never arrives,
 * no answer at all and a 500 while saving, in Chromium and WebKit. The page and
 * the input stay, the words are right, and one form gives at most one row.
 *
 *   node tests/browser/lost-replies.mjs [chromium|webkit]
 *
 * Headless, with its own in-memory Supabase, on the same stand-in build as
 * settlement-refresh.mjs: SKIP_BUILD=1 reuses one. ONLY=<text> runs the tests
 * whose name contains it. SHOTS=<existing folder> saves screenshots.
 */
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import http from 'node:http'
import path from 'node:path'
import { chromium, webkit } from 'playwright-core'
import { endWithMe } from './leave-nothing.mjs'

const APP_PORT = Number(process.env.APP_PORT ?? 3277)
const API_PORT = Number(process.env.API_PORT ?? 54477)
const APP = `http://localhost:${APP_PORT}`
const { SHOTS, ONLY } = process.env
const ENGINES = Object.entries({ chromium, webkit }).filter(([name]) => !process.argv[2] || name === process.argv[2])
const NAMES = { me: '林小華', mei: '張小美', dad: '爸爸' }
const UNSURE = /不確定有沒有記到，請先重新整理看看/

function check(condition, message) { if (!condition) throw new Error(message) }

// ---------- In-memory Supabase; the session's email is `${trip}@…` ----------

const trips = new Map()
let seq = 0
const row = (kind, title, from, to, amount, status = 'approved') => {
  const id = `r${++seq}`
  const at = new Date().toISOString()
  return { id, kind, title, amount, currency: 'TWD', paid_by: from, created_by: 'me', note: null, paid_at: at, created_at: at, payer: { id: from, display_name: NAMES[from] }, expense_splits: [{ expense_id: id, user_id: to, amount, approval_status: status }] }
}
const newTrip = () => ({ rows: [row('expense', '住宿', 'mei', 'me', 2000)], pending: [row('settlement', '還款', 'mei', 'me', 100, 'pending')], ids: new Map(), down: false })

/** Same rules as migration 0033 */
function onceOnly(trip, { p_request_id: id, ...content }, add) {
  const digest = JSON.stringify(content)
  if (trip.ids.has(id)) return trip.ids.get(id) === digest ? 'already_done' : 'changed'
  trip.ids.set(id, digest); add()
  return 'created'
}
const spend = (t, a) => t.rows.push(row('expense', a.p_title, a.p_paid_by, a.p_splits[0].user_id, a.p_amount))
const repay = (t, a) => t.rows.push(row('settlement', '還款', a.p_from_user, a.p_to_user, a.p_amount, 'pending'))

function answer(id, table, a, single) {
  const t = trips.get(id)
  switch (table) {
    case 'trips': return { id, name: '測試帳本', type: 'travel', created_by: 'me', foreign_currency: null, exchange_rate: null, invite_token: 'x', start_date: null, end_date: null }
    case 'trip_members': return Object.keys(NAMES).map(user => ({ trip_id: id, user_id: user, joined_at: '2026-01-01T00:00:00Z', is_manager: false, profiles: { id: user, display_name: NAMES[user], offline_trip_id: user === 'dad' ? id : null, deleted_at: null } }))
    case 'expenses': return single ? { amount: 1, currency: 'TWD', trip_id: id, created_by: 'me' } : t.rows
    case 'expense_splits': return t.pending.map(r => ({ settlement: { ...r, trip_id: id, trip: { name: '測試帳本' }, payer: { display_name: NAMES.mei } } }))
    case 'profiles': return single ? { display_name: NAMES.me } : []
    case 'rpc/create_expense_with_splits': spend(t, a); return 'new'
    case 'rpc/create_settlement': repay(t, a); return 'new'
    case 'rpc/create_expense_once': return onceOnly(t, a, () => spend(t, a))
    case 'rpc/record_settlement': return { status: onceOnly(t, a, () => repay(t, a)), actor: 'me' }
    case 'rpc/write_request_recorded': return t.ids.has(a.p_request_id)
    case 'rpc/remove_expense': {
      const before = t.rows.find(r => r.id === a.p_expense_id)
      t.rows = t.rows.filter(r => r !== before)
      return before ? { actor: 'me', before: { ...before, trip_id: id } } : null
    }
    case 'rpc/confirm_settlement': case 'rpc/reject_expense': t.pending = t.pending.filter(r => r.id !== a.p_expense_id); return null
    case 'rpc/preview_member_merge': return { version: 'v', choices: {}, expenses: [], settlements: [], nets: [], expense_count: 1 }
    case 'rpc/create_trip': return id
    case 'rpc/add_offline_member': return 'new'
    case 'payment_accounts': return null
    default: return []
  }
}
const api = http.createServer(async (req, res) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  const { pathname } = new URL(req.url, 'http://api')
  if (!pathname.startsWith('/rest/') && !pathname.startsWith('/auth/')) { res.writeHead(404).end(); return }
  const { email } = JSON.parse(Buffer.from(req.headers.authorization.split('.')[1], 'base64url'))
  const result = pathname.startsWith('/auth/') ? { id: 'me', aud: 'authenticated', role: 'authenticated', email }
    : answer(email.split('@')[0], pathname.replace('/rest/v1/', ''), raw ? JSON.parse(raw) : {}, (req.headers.accept ?? '').includes('pgrst.object'))
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result))
})
function sessionCookie(id) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  const exp = Math.floor(Date.now() / 1000) + 86_400
  const claims = { sub: 'me', exp, aud: 'authenticated', role: 'authenticated', email: `${id}@example.com` }
  return 'base64-' + encode({ access_token: `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(claims)}.c2ln`, refresh_token: 'r', expires_in: 86_400, expires_at: exp, token_type: 'bearer', user: { id: 'me' } })
}

// ---------- Helpers ----------

/** What happens to the next POSTs of a page, whatever address they go to: one entry each, then normal. */
const FATES = {
  lost: async route => { await route.fetch(); await route.abort('connectionreset') },
  cut: route => route.abort('connectionreset'),
  error: route => route.fulfill({ status: 500, contentType: 'text/html', body: 'Internal Server Error' }),
  silent: () => {},
}
async function open(browser, where = '') {
  const id = `t${++seq}`
  trips.set(id, newTrip())
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block', reducedMotion: 'reduce' })
  await context.addCookies([{ name: 'sb-localhost-auth-token', value: sessionCookie(id), domain: 'localhost', path: '/' }])
  await context.addInitScript(() => localStorage.setItem('push-prompt-dismissed', '1'))
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  page.fates = []
  page.on('dialog', box => box.accept())
  await page.route('**/*', route => {
    const request = route.request()
    // The page's own data, while the server cannot make it
    if (page.down && request.method() === 'GET' && request.headers().rsc) return route.fulfill({ status: 500, contentType: 'text/plain', body: 'down' })
    // Another version is being served, or nobody can tell
    if (page.version && request.url().endsWith('/version')) return page.version === 'unknown' ? route.abort() : route.fulfill({ json: { version: page.version } })
    const fate = request.method() === 'POST' ? page.fates.shift() : null
    return fate ? (FATES[fate] ?? fate)(route) : route.continue()
  })
  await page.goto(APP + (where.startsWith('/') ? where : `/trips/${id}${where && `/${where}`}`), { timeout: 60_000 })
  await page.waitForLoadState('networkidle')
  await page.evaluate(() => { window.notReloaded = true })
  return { page, context, trip: trips.get(id), id }
}
/** The next POST is saved at once, but its answer waits for release(); `fate`: what comes back then. */
function slow(page, fate) {
  let arrive, release
  const arrived = new Promise(resolve => { arrive = resolve })
  const released = new Promise(resolve => { release = resolve })
  page.fates.push(async route => { const response = await route.fetch(); arrive(); await released; await (fate ? FATES[fate](route) : route.fulfill({ response })) })
  return { arrived, release }
}
/** Two forms of the settings, sent one after the other before any answer. */
async function saveTwo(page, secondFate) {
  const form = id => page.locator('form', { has: page.locator(id) })
  const account = form('#account_number')
  await page.fill('#display_name', '小華')
  await page.fill('#bank', '700'); await page.fill('#account_number', '12345678')
  const first = slow(page), second = slow(page, secondFate)
  await form('#display_name').getByRole('button', { name: '儲存' }).click(); await first.arrived
  await account.getByRole('button', { name: /儲存/ }).click(); await second.arrived
  return { first, second, account }
}
const stayed = async page => check(await page.evaluate(() => window.notReloaded === true), 'the page was reloaded')
const unsure = page => page.getByRole('alert').filter({ hasText: UNSURE }).waitFor()
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${page.context().browser().browserType().name()}-${name}.png`) }) }

const add = page => page.getByRole('button', { name: '記一筆', exact: true })
const send = page => page.getByRole('button', { name: '新增費用' })
async function fill(page) {
  await add(page).click()
  await page.fill('#ef-title', '拉麵')
  await page.fill('#ef-amount', '300')
}
async function kept(page, amount = '300') {
  check(await page.inputValue('#ef-title') === '拉麵' && await page.inputValue('#ef-amount') === amount, 'the input is gone')
}
const closed = page => page.locator('#ef-title').waitFor({ state: 'detached' })
const ramen = trip => trip.rows.filter(r => r.title === '拉麵')
const one = (trip, amount = 300) => check(ramen(trip).length === 1 && ramen(trip)[0].amount === amount, `rows: ${ramen(trip).map(r => r.amount)}`)

// ---------- Tests ----------

const TESTS = {
  async 'expense: no connection before sending'(browser) {
    const { page, context, trip } = await open(browser)
    await fill(page)
    await context.setOffline(true)
    await send(page).click()
    await page.getByRole('alert').filter({ hasText: '沒有送出' }).waitFor()
    await shot(page, 'offline')
    await kept(page); await stayed(page)
    check(ramen(trip).length === 0, 'something was sent')
    await context.setOffline(false)
    await send(page).click(); await closed(page); one(trip)
  },
  async 'expense: reply lost, sent again'(browser) {
    const { page, trip } = await open(browser)
    await fill(page)
    page.fates.push('lost', 'lost')
    await send(page).click(); await unsure(page)
    await shot(page, 'lost')
    await kept(page); await stayed(page); one(trip)
    await page.getByRole('button', { name: '新增費用' }).click(); await unsure(page)
    await send(page).click(); await closed(page)
    await page.getByText('拉麵').first().waitFor()
    one(trip); await stayed(page)
  },
  async 'expense: reply lost, 重新整理 finds it'(browser) {
    const { page, trip } = await open(browser)
    await fill(page)
    page.fates.push('lost')
    await send(page).click(); await unsure(page)
    await page.getByRole('button', { name: '重新整理' }).click(); await closed(page)
    await page.getByText('拉麵').first().waitFor()
    one(trip); await stayed(page)
  },
  async 'expense: never arrived, closed and opened again'(browser) {
    const { page, trip } = await open(browser)
    await fill(page)
    page.fates.push('cut')
    await send(page).click(); await unsure(page)
    await page.getByRole('button', { name: '重新整理' }).click()
    await page.getByText('目前還沒有記到').waitFor()
    await page.getByRole('button', { name: '取消' }).click()
    await add(page).click(); await kept(page)
    await shot(page, 'reopened')
    await page.reload(); await page.waitForLoadState('networkidle')
    await add(page).click(); await kept(page)
    await send(page).click(); await closed(page); one(trip)
    await add(page).click()
    check(await page.inputValue('#ef-title') === '', 'the next form is empty')
  },
  async 'expense: reply lost, page loaded again, next form is empty'(browser) {
    const { page, trip } = await open(browser)
    await fill(page)
    page.fates.push('lost')
    await send(page).click(); await unsure(page)
    await page.reload(); await page.waitForLoadState('networkidle')
    await add(page).click()
    check(await page.inputValue('#ef-title') === '', 'offers the recorded one again')
    one(trip)
  },
  async 'expense: reply lost, amount changed, sent again'(browser) {
    const { page, trip } = await open(browser)
    await fill(page)
    page.fates.push('lost')
    await send(page).click(); await unsure(page)
    await page.fill('#ef-amount', '400')
    await send(page).click()
    await page.getByText('這次改的沒有存').waitFor()
    await shot(page, 'changed')
    await kept(page, '400'); one(trip, 300)
  },
  async 'expense: changed, and that reply is lost too'(browser) {
    const { page, trip } = await open(browser)
    await fill(page)
    page.fates.push('lost', 'cut')
    await send(page).click(); await unsure(page)
    await page.fill('#ef-amount', '400')
    await send(page).click(); await unsure(page)
    await page.getByRole('button', { name: '重新整理' }).click()
    await page.getByText('不確定是改之前還是改之後').waitFor()
    one(trip, 300); await stayed(page)
  },
  async 'expense: the first request arrives after the second'(browser) {
    const { page, trip } = await open(browser)
    await fill(page)
    let arrive
    page.fates.push(async route => { const request = route.request(); arrive = () => fetch(request.url(), { method: 'POST', headers: { ...request.headers(), cookie: `sb-localhost-auth-token=${sessionCookie([...trips].find(([, t]) => t === trip)[0])}` }, body: request.postDataBuffer() }); await route.abort('connectionreset') })
    await send(page).click(); await unsure(page)
    await send(page).click(); await closed(page)
    check((await arrive()).ok, 'the late request was not accepted at all')
    one(trip)
  },
  async 'expense: 500'(browser) {
    const { page, trip } = await open(browser)
    await fill(page)
    page.fates.push('error')
    await send(page).click(); await unsure(page)
    await kept(page); await stayed(page)
    await send(page).click(); await closed(page); one(trip)
  },
  async 'expense: no answer, the button comes back'(browser) {
    const { page, trip } = await open(browser)
    await fill(page)
    page.fates.push('silent')
    await send(page).click()
    await page.getByRole('alert').filter({ hasText: '等太久沒有回應' }).waitFor({ timeout: 23_000 })
    await shot(page, 'timeout')
    await kept(page); await stayed(page)
    await send(page).click(); await closed(page); one(trip)
  },
  async 'expense: two forms are two rows, two presses are one'(browser) {
    const { page, trip } = await open(browser)
    for (const count of [1, 2]) {
      await fill(page)
      await send(page).dblclick(); await closed(page)
      check(ramen(trip).length === count, `rows: ${ramen(trip).length}`)
    }
  },
  async 'expense: editing, 500'(browser) {
    const { page, trip } = await open(browser)
    await fill(page); await send(page).click(); await closed(page)
    await page.getByRole('button', { name: /拉麵/ }).first().click()
    await page.getByRole('button', { name: '編輯費用' }).click()
    await page.fill('#ef-amount', '350')
    page.fates.push('error')
    await page.getByRole('button', { name: '儲存變更' }).click(); await unsure(page)
    await kept(page, '350'); await stayed(page); one(trip)
  },
  async 'expense: deleting, reply lost, again'(browser) {
    const { page, trip } = await open(browser)
    await fill(page); await send(page).click(); await closed(page)
    await page.getByRole('button', { name: /拉麵/ }).first().click()
    page.fates.push('lost')
    await page.getByRole('button', { name: '刪除費用' }).click(); await unsure(page)
    await shot(page, 'delete')
    await page.getByRole('button', { name: '刪除費用' }).click()
    await page.getByRole('dialog').waitFor({ state: 'detached' })
    check(ramen(trip).length === 0, 'still there'); await stayed(page)
  },
  async 'settlement: reply lost, sent again'(browser) {
    const { page, trip } = await open(browser, 'balance')
    const mine = () => trip.rows.filter(r => r.kind === 'settlement')
    await page.getByRole('button', { name: '記錄我已付款' }).click()
    await page.fill('#settle-amount', '500')
    page.fates.push('lost')
    const press = () => page.locator('[role=dialog] button[type=submit]').click()
    await press(); await unsure(page)
    await shot(page, 'settlement')
    check(await page.inputValue('#settle-amount') === '500', 'the input is gone')
    await press()
    await page.locator('[role=dialog]').waitFor({ state: 'detached' })
    check(mine().length === 1 && mine()[0].amount === 500, `rows: ${mine().map(r => r.amount)}`)
    await stayed(page)
  },
  async 'review: confirming and rejecting, reply lost, again'(browser) {
    for (const label of ['確認收款', '拒絕']) {
      const { page } = await open(browser, '/review')
      page.fates.push('lost')
      await page.getByRole('button', { name: label }).click(); await unsure(page); await stayed(page)
      await page.getByRole('button', { name: label }).click()
      await page.getByRole('button', { name: label }).waitFor({ state: 'detached' })
      await stayed(page)
    }
  },
  async 'members and ledger settings: 500'(browser) {
    const { page } = await open(browser)
    await page.getByRole('button', { name: '＋ 成員' }).click()
    await page.getByRole('menuitem', { name: /新增臨時成員/ }).click()
    await page.fill('#member-name', '阿姨')
    page.fates.push('error')
    await page.getByRole('button', { name: '新增', exact: true }).click(); await unsure(page)
    check(await page.inputValue('#member-name') === '阿姨', 'the name is gone')
    await page.getByRole('button', { name: '取消' }).click()
    await page.getByRole('button', { name: '設定', exact: true }).click()
    page.fates.push('error')
    await page.getByRole('button', { name: '儲存名稱和日期' }).click(); await unsure(page)
    page.fates.push('error')
    await page.getByRole('button', { name: '刪除帳本' }).click()
    await page.getByRole('alert').filter({ hasText: UNSURE }).nth(1).waitFor()
    await stayed(page)
  },
  async 'a new ledger: 500'(browser) {
    const { page } = await open(browser, '/trips/new')
    await page.fill('#new-trip-name', '東京')
    if (await page.locator('#new-trip-rate').count()) await page.fill('#new-trip-rate', '0.2')
    page.fates.push('error')
    await page.getByRole('button', { name: '建立' }).click()
    await page.getByRole('alert').filter({ hasText: '不確定' }).waitFor()
    check(await page.inputValue('#new-trip-name') === '東京', 'the name is gone'); await stayed(page)
  },
  async 'the empty note about old amounts takes no room'(browser) {
    const { page } = await open(browser)
    await add(page).click()
    const box = await page.locator('form[role=dialog] [role=status]').boundingBox()
    check(!box || (box.width <= 1 && box.height <= 1), `an empty note of ${box?.width}×${box?.height}`)
  },
  // What closes a form must not close the one opened after it: the wait is over 8 s.
  async 'later: a second expense stays open'(browser) {
    const { page, trip } = await open(browser)
    await fill(page); await send(page).click(); await closed(page)
    await fill(page); await page.waitForTimeout(9500)
    await kept(page); one(trip)
  },
  async 'later: after editing and deleting, another expense stays open'(browser) {
    const { page } = await open(browser)
    const details = name => page.getByRole('button', { name }).first().click()
    await fill(page); await send(page).click(); await closed(page)
    await details(/拉麵/)
    await page.getByRole('button', { name: '編輯費用' }).click()
    await page.fill('#ef-amount', '350')
    await page.getByRole('button', { name: '儲存變更' }).click(); await closed(page)
    await fill(page); await page.waitForTimeout(9500); await kept(page)
    await page.getByRole('button', { name: '取消' }).click()
    await details(/拉麵/)
    await page.getByRole('button', { name: '刪除費用' }).click()
    await page.getByRole('dialog').waitFor({ state: 'detached' })
    await details(/住宿/); await page.waitForTimeout(9500)
    check(await page.getByRole('dialog').isVisible(), 'the details were closed')
  },
  async 'later: a second settlement stays open'(browser) {
    const { page } = await open(browser, 'balance')
    const start = page.getByRole('button', { name: '記錄我已付款' })
    await start.click(); await page.fill('#settle-amount', '500')
    await page.locator('[role=dialog] button[type=submit]').click()
    await page.locator('[role=dialog]').waitFor({ state: 'detached' })
    await start.click(); await page.fill('#settle-amount', '77'); await page.waitForTimeout(9500)
    check(await page.inputValue('#settle-amount') === '77', 'the input is gone')
  },
  async 'closed while sending, changed and sent again: the first answer closes nothing'(browser) {
    const { page, trip } = await open(browser)
    await fill(page)
    const first = slow(page)
    await send(page).click(); await first.arrived
    await page.getByRole('button', { name: '取消' }).click()
    await add(page).click(); await kept(page)
    await page.fill('#ef-amount', '400'); await send(page).click()
    await page.getByText('這次改的沒有存').waitFor()
    first.release(); await page.waitForTimeout(2000)
    check(await page.getByText('這次改的沒有存').isVisible(), 'the message is gone')
    await kept(page, '400'); one(trip, 300)
  },
  async 'closed while sending, changed and sent again: the first answer comes first'(browser) {
    const { page, trip } = await open(browser)
    await fill(page)
    const first = slow(page), second = slow(page)
    await send(page).click(); await first.arrived
    await page.getByRole('button', { name: '取消' }).click()
    await add(page).click(); await page.fill('#ef-amount', '400')
    await send(page).click(); await second.arrived
    first.release(); await page.waitForTimeout(2000)
    await kept(page, '400')
    second.release()
    await page.getByText('這次改的沒有存').waitFor(); await page.waitForTimeout(9000)
    check(await page.getByText('這次改的沒有存').isVisible(), 'the message is gone')
    await kept(page, '400'); one(trip, 300)
  },
  async 'closed while sending: the first answer leaves another member form alone'(browser) {
    const { page } = await open(browser)
    const start = async name => {
      await page.getByRole('button', { name: '＋ 成員' }).click()
      await page.getByRole('menuitem', { name: /新增臨時成員/ }).click()
      await page.fill('#member-name', name)
    }
    await start('阿姨')
    const first = slow(page)
    await page.getByRole('button', { name: '新增', exact: true }).click(); await first.arrived
    await page.getByRole('button', { name: '取消' }).click()
    await start('叔叔')
    first.release(); await page.waitForTimeout(2000)
    check(await page.inputValue('#member-name') === '叔叔', 'the form is gone')
  },
  async 'new version: a saved expense shows up, and it says so'(browser) {
    const { page, trip } = await open(browser)
    await fill(page)
    page.version = 'other'
    await send(page).click()
    await page.getByRole('region').getByText('已經記到了').waitFor()
    await page.getByText('拉麵').first().waitFor()
    await shot(page, 'new-version')
    check(await page.evaluate(() => window.notReloaded !== true), 'the page is still the old one'); one(trip)
  },
  async 'new version, put off before: the next expense shows up too, and it says so'(browser) {
    const { page, trip } = await open(browser)
    page.version = 'other'
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.getByRole('button', { name: '先不更新' }).click()
    await fill(page); await send(page).click()
    await page.getByRole('region').getByText('已經記到了').waitFor()
    await page.getByText('拉麵').first().waitFor()
    await shot(page, 'new-version-put-off'); one(trip)
  },
  async 'new version: a settlement is not asked for again'(browser) {
    const { page, trip } = await open(browser, 'balance')
    page.version = 'other'
    const start = page.getByRole('button', { name: '記錄我已付款' })
    await start.click()
    await page.locator('[role=dialog] button[type=submit]').click()
    await page.getByRole('region').getByText('已經記到了').waitFor()
    // Only on the new page itself: its placeholder has no button either
    await page.getByText(/等張小美確認收款，.*不用再付/).waitFor()
    await shot(page, 'new-version-settlement')
    check(await start.count() === 0, 'asked to pay again')
    check(await page.evaluate(() => window.notReloaded !== true), 'the page is still the old one')
    check(trip.rows.filter(r => r.kind === 'settlement').length === 1, 'not one settlement')
  },
  async 'new version, put off before, with other input on the page: says so, loads nothing'(browser) {
    const { page } = await open(browser, '/settings')
    page.version = 'other'
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.getByRole('button', { name: '先不更新' }).click()
    await page.fill('#account_number', '12345678')
    await page.fill('#display_name', '小華')
    await page.locator('form', { has: page.locator('#display_name') }).getByRole('button', { name: '儲存' }).click()
    await page.getByRole('region').getByText('已經記到了').waitFor()
    await shot(page, 'new-version-input')
    check(await page.inputValue('#account_number') === '12345678', 'the input is gone'); await stayed(page)
  },
  async 'new version: the edit that was not saved is still explained'(browser) {
    const { page, trip } = await open(browser)
    await fill(page)
    page.fates.push('lost')
    await send(page).click(); await unsure(page)
    await page.fill('#ef-amount', '400')
    page.version = 'other'
    await send(page).click()
    await page.getByText('這次改的沒有存').waitFor(); await page.waitForTimeout(1500)
    check(await page.getByText('剛剛的變更已經記到了').count() === 0, 'says that the change was recorded')
    await page.getByRole('dialog').getByText('金額可能不是最新').waitFor()
    await shot(page, 'new-version-not-saved')
    await stayed(page); await kept(page, '400'); one(trip, 300)
  },
  async 'new version, two at once: the second fails, and both can be read'(browser) {
    const { page } = await open(browser, '/settings')
    page.version = 'other'
    const { first, second, account } = await saveTwo(page, 'error')
    first.release()
    await page.getByRole('region').getByText(/已經記到了.*請更新/).waitFor(); await page.waitForTimeout(1500)
    await stayed(page)
    second.release()
    await account.getByRole('alert').filter({ hasText: '不確定' }).waitFor(); await page.waitForTimeout(1500)
    await stayed(page)
    await shot(page, 'two-at-once')
    check(await account.getByRole('alert').filter({ hasText: '不確定' }).isVisible(), 'the error is gone')
    await page.getByRole('region').getByText('剛剛的變更已經記到了').waitFor()
    check(await page.inputValue('#account_number') === '12345678', 'the input is gone')
  },
  async 'new version, two at once: both saved, loaded again once'(browser) {
    for (const together of [false, true]) {
      const { page } = await open(browser, '/settings')
      page.version = 'other'
      const { first, second } = await saveTwo(page)
      let loads = 0
      // Not framenavigated: the router's own replaceState counts there too
      page.on('request', request => { if (request.isNavigationRequest() && request.frame() === page.mainFrame()) loads++ })
      first.release()
      if (!together) { await page.waitForTimeout(1500); check(loads === 0, 'loaded again while the second was on its way') }
      second.release()
      await page.waitForFunction(() => window.notReloaded !== true)
      await page.getByRole('region').getByText('剛剛的變更已經記到了').waitFor(); await page.waitForTimeout(1500)
      check(loads === 1, `loaded again ${loads} times`)
    }
  },
  async 'new version: what was chosen with a button is not thrown away'(browser) {
    const settings = page => page.getByRole('button', { name: '設定', exact: true }).click()
    const choices = {
      type: async page => { await settings(page); return page.getByRole('radio', { name: '聚餐' }) },
      dates: async page => { await settings(page); return page.getByRole('button', { name: '單日' }) },
      split: async page => {
        await page.getByRole('button', { name: /住宿/ }).first().click()
        await page.getByRole('button', { name: '編輯費用' }).click()
        return page.getByRole('button', { name: '自訂金額', exact: true })
      },
    }
    for (const [what, find] of Object.entries(choices)) {
      const { page } = await open(browser)
      page.version = 'other'
      await fill(page)
      const first = slow(page)
      await send(page).click(); await first.arrived
      await page.getByRole('button', { name: '取消' }).click()
      const choice = await find(page)
      await choice.click()
      first.release()
      await page.locator('[data-app-update]').getByText('已經記到了').first().waitFor({ state: 'attached' }); await page.waitForTimeout(1500)
      check(await page.evaluate(() => window.notReloaded === true), `${what}: the page was reloaded`)
      check([await choice.getAttribute('aria-pressed'), await choice.getAttribute('aria-checked')].includes('true'), `${what}: the choice is gone`)
    }
  },
  async 'new version: a photo that was moved stays, and saving it loads the page again'(browser) {
    const { page } = await open(browser, '/settings')
    page.version = 'other'
    const first = slow(page)
    await page.fill('#display_name', '小華')
    await page.locator('form', { has: page.locator('#display_name') }).getByRole('button', { name: '儲存' }).click()
    await first.arrived
    await page.locator('input[type=file]').setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: await page.screenshot() })
    const picture = page.getByRole('img', { name: /照片預覽/ })
    const { x, y } = await picture.boundingBox()
    await page.mouse.move(x + 100, y + 100); await page.mouse.down(); await page.mouse.move(x + 60, y + 60, { steps: 4 }); await page.mouse.up()
    first.release(); await page.waitForTimeout(2500)
    await stayed(page); check(await picture.isVisible(), 'the photo is gone')
    await page.getByRole('dialog').getByRole('button', { name: '儲存' }).click()
    await page.waitForFunction(() => window.notReloaded !== true)
    await page.getByRole('region').getByText('剛剛的變更已經記到了').waitFor()
  },
  async 'signed out while asking whether it was recorded: does not say that it was not'(browser) {
    const { page } = await open(browser)
    await fill(page)
    page.fates.push('lost', route => route.fulfill({ json: { result: { error: '登入已經失效，這次沒有存。請重新登入。', access: 'login' } } }))
    await send(page).click(); await unsure(page)
    await page.getByRole('dialog').getByRole('button', { name: '重新整理' }).click()
    await page.getByRole('alert').filter({ hasText: '還不知道有沒有記到' }).waitFor()
    check(await page.getByText('沒有存').count() === 0, 'says that it was not saved'); await kept(page)
  },
  async 'saved, but the page cannot be brought up to date: says so'(browser) {
    const { page, trip } = await open(browser)
    await fill(page)
    page.version = 'unknown'
    await send(page).click(); await closed(page)
    await page.getByRole('region').getByText('已經記到了').waitFor()
    one(trip); await stayed(page)
  },
  async 'a new ledger, nobody knows: the way to the list'(browser) {
    const { page } = await open(browser, '/trips/new')
    await page.fill('#new-trip-name', '東京')
    if (await page.locator('#new-trip-rate').count()) await page.fill('#new-trip-rate', '0.2')
    page.fates.push('lost')
    await page.getByRole('button', { name: '建立' }).click()
    await shot(page, 'new-ledger')
    await page.getByRole('button', { name: '到帳本清單看' }).click()
    await page.waitForURL(/\/trips$/)
  },
  async 'signing out while notifications do not answer'(browser) {
    const { page } = await open(browser, '/settings')
    await page.evaluate(() => {
      window.PushManager ??= function () {}
      Object.defineProperty(navigator, 'serviceWorker', { value: { getRegistration: () => new Promise(() => {}) }, configurable: true })
    })
    await page.getByRole('button', { name: '登出' }).click()
    await page.waitForURL(/\/login/, { timeout: 12_000 })
  },
  async 'merge fails while the page cannot be loaded: the message stays'(browser) {
    const { page } = await open(browser)
    await page.getByRole('button', { name: '＋ 成員' }).click()
    await page.getByRole('menuitem', { name: /合併重複成員/ }).click()
    await page.getByRole('button', { name: '爸爸' }).click()
    await page.getByRole('radio', { name: /張小美/ }).check()
    await page.getByRole('button', { name: '下一步，看金額怎麼變' }).click()
    page.fates.push('error')
    page.down = true
    await page.getByRole('button', { name: /^把「爸爸」合併到/ }).click()
    await page.getByText('不確定有沒有完成').waitFor()
    await page.waitForTimeout(3000)
    await stayed(page)
    check(await page.getByText('不確定有沒有完成').isVisible(), 'the message is gone')
    await shot(page, 'merge')
  },
}

// ---------- Run ----------

const env = { ...process.env, NEXT_PUBLIC_SUPABASE_URL: `http://localhost:${API_PORT}`, NEXT_PUBLIC_SUPABASE_ANON_KEY: 'stand-in', NEXT_PUBLIC_SITE_URL: APP, SUPABASE_SERVICE_ROLE_KEY: '', NEXT_PUBLIC_ADSENSE_CLIENT: '', NEXT_TELEMETRY_DISABLED: '1' }
const NEXT = 'node_modules/next/dist/bin/next'
if (!process.env.SKIP_BUILD) {
  const build = spawnSync(process.execPath, [NEXT, 'build'], { env, encoding: 'utf8' })
  if (build.status !== 0) { console.error(build.stdout, build.stderr); process.exit(1) }
}
let failures = 0
try {
  api.listen(API_PORT, 'localhost')
  await once(api, 'listening')
  const app = endWithMe(spawn(process.execPath, [NEXT, 'start', '-p', String(APP_PORT)], { env, stdio: ['ignore', 'pipe', 'ignore'] }))
  const exited = once(app, 'exit').then(() => { throw new Error('next start exited; is the port in use?') })
  const ready = (async () => { for await (const chunk of app.stdout) if (String(chunk).includes('Ready')) return })()
  await Promise.race([ready, exited])
  exited.catch(() => {})
  app.stdout.resume()
  const browsers = Object.fromEntries(await Promise.all(ENGINES.map(async ([engine, type]) => [engine, await type.launch({ headless: true })])))
  const jobs = ENGINES.flatMap(([engine]) => Object.keys(TESTS).filter(name => !ONLY || name.includes(ONLY)).map(name => ({ engine, name })))
  await Promise.all(Array.from({ length: Number(process.env.WORKERS ?? 8) }, async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      const { engine, name } = job
      const contexts = []
      try {
        await TESTS[name]({ newContext: async options => { const context = await browsers[engine].newContext(options); contexts.push(context); return context } })
        console.log(`PASS ${engine} ${name}`)
      } catch (error) {
        failures++
        console.log(`FAIL ${engine} ${name}\n     ${error.message.split('\n').slice(0, 3).join(' | ').slice(0, 300)}`)
      }
      for (const context of contexts) await context.close()
    }
  }))
} catch (error) {
  failures++
  console.error(error)
}
process.exit(failures ? 1 : 0)
