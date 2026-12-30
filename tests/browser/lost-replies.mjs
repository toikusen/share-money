/**
 * Browser test for SHARE-OFFLINE-1: no connection, a reply that never arrives,
 * no answer at all and a 500 while saving, in Chromium and WebKit. The page and
 * the input stay, the words are right, and one form gives at most one row.
 * SHARE-LATE-1: what arrives late does not replace what was saved after it.
 * SHARE-RATE-1: neither does a setting, the exchange rate above all.
 *
 *   node tests/browser/lost-replies.mjs [chromium|webkit]
 *
 * Headless, with its own in-memory Supabase, on the same stand-in build as
 * settlement-refresh.mjs: SKIP_BUILD=1 reuses one. ONLY=<pattern> runs the tests
 * whose name matches it. SHOTS=<existing folder> saves screenshots.
 */
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import http from 'node:http'
import path from 'node:path'
import { chromium, webkit } from 'playwright-core'
import { countOf, restAnswer } from '../fake-ledger.mjs'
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
  return { id, kind, title, amount, currency: 'TWD', paid_by: from, created_by: 'me', note: null, version: 1, paid_at: at, created_at: at, payer: { id: from, display_name: NAMES[from] }, expense_splits: [{ expense_id: id, user_id: to, amount, approval_status: status }] }
}
const newTrip = () => ({ rows: [row('expense', '住宿', 'mei', 'me', 2000)], pending: [row('settlement', '還款', 'mei', 'me', 100, 'pending')], ids: new Map(), ledgers: [], down: false, versions: {}, writes: 0,
  ledger: { name: '測試帳本', type: 'travel', start_date: null, end_date: null, foreign_currency: null, exchange_rate: null }, managers: new Set(), names: { ...NAMES }, account: null })

/** Same rules as migration 0033 */
function onceOnly(trip, { p_request_id: id, ...content }, add) {
  const digest = JSON.stringify(content)
  if (trip.ids.has(id)) return trip.ids.get(id) === digest ? 'already_done' : 'changed'
  trip.ids.set(id, digest); add()
  return 'created'
}
const spend = (t, a) => t.rows.push(row('expense', a.p_title, a.p_paid_by, a.p_splits[0].user_id, a.p_amount))
const repay = (t, a) => t.rows.push(row('settlement', '還款', a.p_from_user, a.p_to_user, a.p_amount, 'pending'))

/** Writes over the expense, whoever asks and however late: change_expense of 0034 */
function change(row, a) {
  if (!row) return null
  const before = structuredClone(row)
  Object.assign(row, { title: a.p_title, amount: a.p_amount, paid_by: a.p_paid_by, paid_at: a.p_paid_at, note: a.p_note, version: row.version + 2 })
  row.expense_splits = a.p_splits.map(s => ({ ...s, expense_id: row.id, approval_status: 'approved' }))
  return { actor: 'me', before, after: structuredClone(row) }
}
/** Same rules as migration 0035 */
function save(t, tripId, { p_request_id: id, p_version, p_earlier, ...a }) {
  const row = t.rows.find(r => r.id === a.p_expense_id)
  const known = t.ids.get(id), digest = JSON.stringify(a), was_saved = known?.digest === digest
  if (!row) return { status: 'gone', was_saved }
  if (was_saved && known.version === row.version) return { status: 'already_done' }
  if (known || !(p_version === row.version || p_earlier.some(e => t.ids.get(e)?.version === row.version))) return { status: 'conflict', was_saved, current: { ...structuredClone(row), trip_id: tripId } }
  const done = change(row, a)
  t.ids.set(id, { digest, version: row.version })
  return { status: 'saved', ...done }
}
/** `late`: like 0034, where a rejection also turned a confirmed one around */
function settle(t, a, status, late) {
  const split = t.pending.find(r => r.id === a.p_expense_id)?.expense_splits[0]
  if (!split) return { status: 'gone', changed: false }
  const changed = split.approval_status === 'pending' || !!late
  if (changed) split.approval_status = status
  return { status: split.approval_status, changed }
}
function ledger(t, id, { p_request_id, ...a }) {
  const digest = JSON.stringify(a), known = p_request_id && t.ids.get(p_request_id)
  if (known) return { trip_id: known.trip_id, status: known.digest === digest ? 'already_done' : 'changed' }
  const trip_id = `${id}-${t.ledgers.push(a.p_name)}`
  t.ids.set(p_request_id, { digest, trip_id })
  return { trip_id, status: 'created' }
}

/** A new version for what was written, with whatever function */
const touch = (t, ...keys) => { t.writes++; for (const key of keys) t.versions[key] = ++seq }
/**
 * Same rules as migration 0036. `now` and `sent`: value by setting; `scope`: whose, when not the ledger's.
 */
function setting(t, { p_request_id: id, p_versions, p_earlier }, now, sent, current, write, scope = '') {
  const known = t.ids.get(id), version = f => t.versions[f + scope] ?? 0
  const pick = fields => Object.fromEntries(fields.map(f => [f, version(f)]))
  const own = Object.keys(sent).filter(f => !known && (p_versions[f] === version(f) || p_earlier.some(e => t.ids.get(e)?.[f + scope] === version(f))))
  const blocked = Object.keys(sent).filter(f => !own.includes(f) && JSON.stringify(now[f]) !== JSON.stringify(sent[f]))
  if (blocked.length) return { status: 'conflict', fields: blocked, versions: pick(blocked), was_saved: !!known, current: structuredClone(current) }
  if (known) return { status: 'already_done', versions: pick(Object.keys(sent)) }
  write(); touch(t, ...Object.keys(sent).map(f => f + scope))
  t.ids.set(id, Object.fromEntries(own.map(f => [f + scope, version(f)])))
  return { status: 'saved', versions: pick(Object.keys(sent)) }
}
const ledgerNow = t => ({ name: t.ledger.name, type: t.ledger.type, start: t.ledger.start_date, end: t.ledger.end_date, currency: t.ledger.foreign_currency, rate: t.ledger.exchange_rate, has_expenses: t.rows.length > 0 })
const setRate = (t, a) => setting(t, a, { rate: [t.ledger.foreign_currency, t.ledger.exchange_rate] }, { rate: [a.p_currency, a.p_rate] }, ledgerNow(t), () => Object.assign(t.ledger, { foreign_currency: a.p_currency, exchange_rate: a.p_rate }))

function answer(id, table, a, single, method) {
  const t = trips.get(id)
  switch (table) {
    case 'rpc/save_trip_rate': case 'rpc/save_trip_currency': return setRate(t, a)
    case 'rpc/save_trip_info': {
      const { name, type, start_date: start, end_date: end } = t.ledger
      return setting(t, a, { name, type, dates: { start, end } }, a.p_changes, ledgerNow(t), () => {
        const { dates, ...rest } = a.p_changes
        Object.assign(t.ledger, rest, dates && { start_date: dates.start, end_date: dates.end })
      })
    }
    case 'rpc/save_trip_manager': return setting(t, a, { manager: t.managers.has(a.p_user_id) }, { manager: a.p_manager }, { manager: t.managers.has(a.p_user_id) }, () => t.managers[a.p_manager ? 'add' : 'delete'](a.p_user_id), a.p_user_id)
    case 'rpc/save_profile_name': return setting(t, a, { name: t.names[a.p_user_id] }, { name: a.p_name }, { name: t.names[a.p_user_id] }, () => { t.names[a.p_user_id] = a.p_name }, a.p_user_id)
    case 'rpc/my_payment_account': return { account: t.account, versions: { payment: t.versions.payment ?? 0 } }
    case 'rpc/save_payment_account': return setting(t, a, { payment: t.account }, { payment: a.p_account }, t.account, () => { t.account = a.p_account })
    case 'rpc/drop_payment_account': return setting(t, a, { payment: t.account }, { payment: null }, t.account, () => { t.account = null })
    // What the website used before 0036: whatever arrives last wins
    case 'rpc/update_trip_exchange_rate': t.ledger.exchange_rate = a.p_rate; touch(t, 'rate'); return null
    case 'rpc/update_trip_currency': Object.assign(t.ledger, { foreign_currency: a.p_foreign_currency, exchange_rate: a.p_rate }); touch(t, 'rate'); return null
    case 'rpc/update_trip_info': Object.assign(t.ledger, { name: a.p_name, type: a.p_type, start_date: a.p_start_date, end_date: a.p_end_date }); touch(t, 'name', 'type', 'dates'); return null
    case 'rpc/set_trip_manager': t.managers[a.p_manager ? 'add' : 'delete'](a.p_user_id); touch(t, `manager${a.p_user_id}`); return null
    case 'rpc/rename_offline_member': t.names[a.p_offline_id] = a.p_name; touch(t, `name${a.p_offline_id}`); return null
    case 'trips': return { id, created_by: 'me', invite_token: 'x', ...t.ledger, setting_versions: { rate: 0, name: 0, type: 0, dates: 0, ...t.versions } }
    case 'trip_members': return Object.keys(NAMES).filter(user => user !== t.left).map(user => ({ trip_id: id, user_id: user, joined_at: '2026-01-01T00:00:00Z', is_manager: t.managers.has(user), setting_versions: { manager: t.versions[`manager${user}`] ?? 0 }, profiles: { id: user, display_name: t.names[user], offline_trip_id: user === 'dad' ? id : null, deleted_at: null, setting_versions: { name: t.versions[`name${user}`] ?? 0 } } }))
    case 'expenses': return single ? { amount: 1, currency: 'TWD', trip_id: id, created_by: 'me' } : t.rows
    case 'expense_splits': return t.pending.filter(r => r.expense_splits[0].approval_status === 'pending').map(r => ({ settlement: { ...r, trip_id: id, trip: { name: '測試帳本' }, payer: { display_name: NAMES.mei } } }))
    case 'profiles':
      if (method === 'PATCH') { t.names.me = a.display_name; touch(t, 'nameme'); return null }
      return single ? { display_name: t.names.me, setting_versions: { name: t.versions.nameme ?? 0 } } : []
    case 'rpc/create_expense_with_splits': spend(t, a); return 'new'
    case 'rpc/create_settlement': repay(t, a); return 'new'
    case 'rpc/create_expense_once': return onceOnly(t, a, () => spend(t, a))
    case 'rpc/record_settlement': return { status: onceOnly(t, a, () => repay(t, a)), actor: 'me' }
    case 'rpc/write_request_recorded': return t.ids.has(a.p_request_id)
    case 'rpc/save_expense': return save(t, id, a)
    case 'rpc/change_expense': return change(t.rows.find(r => r.id === a.p_expense_id), a)
    case 'rpc/drop_expense': {
      const row = t.rows.find(r => r.id === a.p_expense_id)
      if (!row) return { status: 'gone' }
      if (row.version !== a.p_version) return { status: 'conflict', current: structuredClone(row) }
      t.rows = t.rows.filter(r => r !== row)
      return { status: 'deleted', actor: 'me', before: { ...row, trip_id: id } }
    }
    case 'rpc/remove_expense': {
      const before = t.rows.find(r => r.id === a.p_expense_id)
      t.rows = t.rows.filter(r => r !== before)
      return before ? { actor: 'me', before: { ...before, trip_id: id } } : null
    }
    case 'rpc/answer_settlement': return settle(t, a, a.p_accept ? 'approved' : 'rejected')
    case 'rpc/confirm_settlement': settle(t, a, 'approved'); return null
    case 'rpc/reject_expense': return settle(t, a, 'rejected', true).changed
    case 'rpc/preview_member_merge': return { version: 'v', choices: {}, expenses: [], settlements: [], nets: [], expense_count: 1 }
    case 'rpc/create_trip_once': return ledger(t, id, a)
    case 'rpc/create_trip': return ledger(t, id, a).trip_id
    case 'rpc/add_offline_member': return 'new'
    case 'payment_accounts':
      if (method === 'GET') return t.account
      t.account = method === 'DELETE' ? null : { bank_code: a.bank_code, account_number: a.account_number, account_holder: a.account_holder }
      touch(t, 'payment')
      return null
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
    : restAnswer(url, table => answer(email.split('@')[0], table, raw ? JSON.parse(raw) : {}, (req.headers.accept ?? '').includes('pgrst.object'), req.method))
  res.writeHead(200, { 'content-type': 'application/json', ...countOf(result) }).end(JSON.stringify(result))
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
async function open(browser, where = '', prepare = () => {}) {
  const id = `t${++seq}`
  trips.set(id, newTrip())
  prepare(trips.get(id))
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
/** The next POST gets no answer and does not arrive, until deliver() sends it from the network it was stuck in. */
function late(page, id) {
  let request
  page.fates.push(async route => { request = route.request(); await route.abort('connectionreset') })
  return async () => {
    const response = await fetch(request.url(), { method: 'POST', headers: { ...request.headers(), cookie: `sb-localhost-auth-token=${sessionCookie(id)}` }, body: request.postDataBuffer() })
    check(response.ok, 'the late request was not accepted at all')
    return (await response.json()).result
  }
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

const update = page => page.getByRole('button', { name: '儲存變更' })
async function edit(page, amount) {
  await page.getByRole('button', { name: /拉麵/ }).first().click()
  await page.getByRole('button', { name: '編輯費用' }).click()
  await page.fill('#ef-amount', amount)
}
const create = page => page.getByRole('button', { name: '建立', exact: true })
async function nameLedger(page) {
  await page.fill('#new-trip-name', '東京')
  if (await page.locator('#new-trip-rate').count()) await page.fill('#new-trip-rate', '0.2')
}

const ledgerSettings = page => page.getByRole('button', { name: '設定', exact: true }).click()
const yen = trip => { Object.assign(trip.ledger, { foreign_currency: 'JPY', exchange_rate: 0.2 }); trip.rows.push({ ...row('expense', '壽司', 'mei', 'me', 1000), currency: 'JPY' }) }
async function sendRate(page, rate) {
  await page.fill('#trip-rate', rate)
  await page.getByRole('button', { name: '更新匯率' }).click()
}
const blocked = (page, text) => page.getByRole('alert').filter({ hasText: text }).filter({ hasText: '剛剛被改過（也可能是你先前送出的那次）' }).waitFor()
const refused = reply => check(reply.changed === true && /剛剛被改過/.test(reply.error), `the late one was told ${JSON.stringify(reply)}`)
const same = (is, want, what) => check(JSON.stringify(is) === JSON.stringify(want), `${what}: ${JSON.stringify(is)}`)
/** Somebody else, or my other phone, writes meanwhile. */
const elsewhere = (trip, change, ...keys) => { change(trip); touch(trip, ...keys) }

// ---------- Tests ----------

const TESTS = {
  async 'rate: the first request arrives after the second: the amounts stay'(browser) {
    const { page, trip, id } = await open(browser, '', yen)
    await ledgerSettings(page)
    const deliver = late(page, id)
    await sendRate(page, '0.3'); await unsure(page)
    await sendRate(page, '0.25'); await page.getByText('已更新匯率').waitFor()
    refused(await deliver())
    same(trip.ledger.exchange_rate, 0.25, 'rate')
    await page.goto(`${APP}/trips/${id}/balance`); await page.waitForLoadState('networkidle')
    // 2000 + 1000 yen at 0.25; it would be 2300 at the late rate
    await page.getByText('NT$2,250').first().waitFor()
    check(await page.getByText('NT$2,300').count() === 0, 'the late rate counts'); await shot(page, 'late-rate-balance')
  },
  async 'rate: sent as 0.3, 0.25 and 0.3 again; then the first two arrive'(browser) {
    const { page, trip, id } = await open(browser, '', yen)
    await ledgerSettings(page)
    const first = late(page, id), second = late(page, id)
    await sendRate(page, '0.3'); await unsure(page)
    await sendRate(page, '0.25'); await unsure(page)
    await sendRate(page, '0.3'); await page.getByText('已更新匯率').waitFor()
    await first(); refused(await second())
    same(trip.ledger.exchange_rate, 0.3, 'rate')
    await page.goto(`${APP}/trips/${id}/balance`); await page.waitForLoadState('networkidle')
    await page.getByText('NT$2,300').first().waitFor()
  },
  async 'rate: put back to what it was, then the change arrives'(browser) {
    const { page, trip, id } = await open(browser, '', yen)
    await ledgerSettings(page)
    const deliver = late(page, id)
    await sendRate(page, '0.3'); await unsure(page)
    await sendRate(page, '0.2'); await page.getByText('已更新匯率').waitFor()
    refused(await deliver()); same(trip.ledger.exchange_rate, 0.2, 'rate')
  },
  async 'rate: reply lost, sent again, then another one'(browser) {
    const { page, trip } = await open(browser, '', yen)
    await ledgerSettings(page)
    page.fates.push('lost')
    await sendRate(page, '0.3'); await unsure(page)
    await sendRate(page, '0.3'); await page.getByText('已更新匯率').waitFor()
    same([trip.ledger.exchange_rate, trip.writes], [0.3, 1], 'written once')
    page.fates.push('lost')
    await sendRate(page, '0.31'); await unsure(page)
    await sendRate(page, '0.32'); await page.getByText('已更新匯率').waitFor()
    same(trip.ledger.exchange_rate, 0.32, 'rate')
  },
  async 'rate: changed by somebody else while the form is open'(browser) {
    const { page, trip } = await open(browser, '', yen)
    await ledgerSettings(page)
    elsewhere(trip, t => { t.ledger.exchange_rate = 0.22 }, 'rate')
    await sendRate(page, '0.3'); await blocked(page, '現在是 1 JPY = 0.22 TWD')
    await shot(page, 'rate-blocked')
    check(await page.inputValue('#trip-rate') === '0.3', 'the input is gone'); same(trip.ledger.exchange_rate, 0.22, 'rate')
    await page.getByRole('button', { name: '更新匯率' }).click(); await page.getByText('已更新匯率').waitFor()
    same(trip.ledger.exchange_rate, 0.3, 'rate'); await stayed(page)
  },
  async 'currency: the first request arrives after the second'(browser) {
    const { page, trip, id } = await open(browser, '', t => { t.rows = []; Object.assign(t.ledger, { foreign_currency: 'JPY', exchange_rate: 0.2 }) })
    await ledgerSettings(page)
    const choose = async (currency, rate) => {
      await page.getByLabel('外幣幣別').selectOption(currency); await page.getByLabel('匯率', { exact: true }).fill(rate)
      await page.getByRole('button', { name: '更新匯率' }).click()
    }
    const deliver = late(page, id)
    await choose('USD', '32'); await unsure(page)
    await choose('KRW', '0.02'); await page.getByText(/1 .+ = NT\$0\.02/).first().waitFor()
    refused(await deliver()); same([trip.ledger.foreign_currency, trip.ledger.exchange_rate], ['KRW', 0.02], 'currency')
  },
  async 'currency: somebody else started another one: the form and the message stay'(browser) {
    const { page, trip } = await open(browser)
    await ledgerSettings(page)
    await page.getByRole('button', { name: '＋ 開啟外幣記帳' }).click()
    await page.getByLabel('外幣幣別').selectOption('USD'); await page.getByLabel('匯率', { exact: true }).fill('32')
    elsewhere(trip, t => Object.assign(t.ledger, { foreign_currency: 'JPY', exchange_rate: 0.2 }), 'rate')
    await page.getByRole('button', { name: '開啟', exact: true }).click()
    await blocked(page, '現在是 1 JPY = 0.2 TWD，而且已經有費用，不能再換幣別'); await page.waitForTimeout(1500)
    await shot(page, 'currency-blocked')
    check(await page.getByLabel('匯率', { exact: true }).inputValue() === '32', 'the input is gone'); same(trip.ledger.foreign_currency, 'JPY', 'currency')
  },
  async 'managers: the first request arrives after the second'(browser) {
    const { page, trip, id } = await open(browser)
    await ledgerSettings(page); await page.getByRole('button', { name: '設定管理者' }).click()
    const mei = page.getByRole('switch', { name: /張小美/ })
    const deliver = late(page, id)
    await mei.click(); await unsure(page)
    page.fates.push('lost')
    await mei.click(); await unsure(page)
    same([[...trip.managers], trip.writes], [['mei'], 1], 'manager')
    await mei.click(); await page.getByRole('switch', { name: /張小美/, checked: true }).waitFor(); same(trip.writes, 1, 'written once')
    await mei.click(); await page.getByRole('switch', { name: /張小美/, checked: false }).waitFor()
    const { success } = await deliver()
    check(!success, 'the late one was accepted'); same([...trip.managers], [], 'managers')
  },
  async 'managers: changed on another phone: says what it is, pressing again does it'(browser) {
    const { page, trip } = await open(browser)
    await ledgerSettings(page); await page.getByRole('button', { name: '設定管理者' }).click()
    elsewhere(trip, () => {}, 'managermei')
    await page.getByRole('switch', { name: /張小美/ }).click(); await blocked(page, '現在是一般成員，所以這次沒有變更')
    await shot(page, 'manager-blocked'); same([...trip.managers], [], 'managers')
    await page.getByRole('switch', { name: /張小美/ }).click(); await page.getByRole('switch', { name: /張小美/, checked: true }).waitFor()
  },
  async 'payment account: a late one and a late deletion change nothing'(browser) {
    const { page, trip, id } = await open(browser, '/settings')
    const form = page.locator('form', { has: page.locator('#account_number') })
    const store = async number => { await page.fill('#bank', '700'); await page.fill('#account_number', number); await form.getByRole('button', { name: '儲存' }).click() }
    const first = late(page, id)
    await store('111111'); await unsure(page)
    await store('222222'); await form.getByText('已更新').waitFor()
    refused(await first()); same(trip.account.account_number, '222222', 'account')
    const deletion = late(page, id)
    await form.getByRole('button', { name: '刪除帳戶' }).click(); await unsure(page)
    await store('333333'); await form.getByText('已更新').waitFor()
    refused(await deletion()); same(trip.account.account_number, '333333', 'account')
  },
  async 'payment account: changed on another phone while the form is open'(browser) {
    const { page, trip } = await open(browser, '/settings')
    elsewhere(trip, t => { t.account = { bank_code: '808', account_number: '999999', account_holder: null } }, 'payment')
    const form = page.locator('form', { has: page.locator('#account_number') })
    await page.fill('#bank', '700'); await page.fill('#account_number', '111111')
    await form.getByRole('button', { name: '儲存' }).click(); await blocked(page, /現在是 808 .*999999。你填的還沒有存進去/)
    await shot(page, 'account-blocked')
    check(await page.inputValue('#account_number') === '111111', 'the input is gone'); same(trip.account.account_number, '999999', 'account')
    await form.getByRole('button', { name: '儲存' }).click(); await form.getByText('已更新').waitFor(); same(trip.account.account_number, '111111', 'account')
  },
  async 'names: the first request arrives after the second'(browser) {
    const mine = await open(browser, '/settings')
    const save = async name => { await mine.page.fill('#display_name', name); await mine.page.locator('form', { has: mine.page.locator('#display_name') }).getByRole('button', { name: '儲存' }).click() }
    const first = late(mine.page, mine.id)
    await save('舊的'); await unsure(mine.page); await save('新的'); await mine.page.getByText('已更新').waitFor()
    refused(await first()); same(mine.trip.names.me, '新的', 'my name')

    const { page, trip, id } = await open(browser)
    await page.getByRole('button', { name: /^3 人/ }).click(); await page.getByRole('button', { name: /爸爸/ }).click()
    const rename = async name => { await page.fill('#member-name', name); await page.getByRole('button', { name: '儲存名字' }).click() }
    const second = late(page, id)
    await rename('阿爸'); await unsure(page); await rename('老爸'); await page.locator('#member-name').waitFor({ state: 'detached' })
    refused(await second()); same(trip.names.dad, '老爸', 'their name')
  },
  async 'ledger: a name from one phone, dates from another, both stay'(browser) {
    const { page, trip, id } = await open(browser)
    await ledgerSettings(page)
    elsewhere(trip, t => { t.ledger.name = '東京' }, 'name')
    await page.getByRole('button', { name: '單日' }).click(); await page.getByLabel('日期', { exact: true }).fill('2026-03-01')
    const deliver = late(page, id)
    await page.getByRole('button', { name: '儲存名稱和日期' }).click(); await unsure(page)
    await page.getByLabel('日期', { exact: true }).fill('2026-03-02')
    await page.getByRole('button', { name: '儲存名稱和日期' }).click(); await page.getByRole('heading', { name: '帳本設定' }).waitFor({ state: 'detached' })
    refused(await deliver()); same([trip.ledger.name, trip.ledger.start_date, trip.ledger.end_date], ['東京', '2026-03-02', '2026-03-02'], 'ledger')

    await ledgerSettings(page)
    elsewhere(trip, t => { t.ledger.name = '大阪' }, 'name')
    await page.fill('#edit-trip-name', '京都')
    await page.getByRole('button', { name: '儲存名稱和日期' }).click(); await blocked(page, '現在是「大阪」')
    await shot(page, 'ledger-blocked')
    check(await page.inputValue('#edit-trip-name') === '京都', 'the input is gone')
    await page.getByRole('button', { name: '儲存名稱和日期' }).click(); await page.getByRole('heading', { name: '帳本設定' }).waitFor({ state: 'detached' })
    same(trip.ledger.name, '京都', 'name')
  },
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
  async 'late: an older edit does not replace the newer one'(browser) {
    const { page, trip, id } = await open(browser)
    await fill(page); await send(page).click(); await closed(page)
    await edit(page, '350')
    const deliver = late(page, id)
    await update(page).click(); await unsure(page)
    await page.fill('#ef-amount', '400'); await update(page).click(); await closed(page)
    one(trip, 400)
    const told = await deliver()
    one(trip, 400); check(/NT\$400/.test(told.error), `the late one was told ${JSON.stringify(told)}`)
  },
  async 'late: my first edit was saved, its reply lost, then I save another'(browser) {
    const { page, trip } = await open(browser)
    await fill(page); await send(page).click(); await closed(page)
    await edit(page, '350')
    page.fates.push('lost')
    await update(page).click(); await unsure(page); one(trip, 350)
    await page.fill('#ef-amount', '400'); await update(page).click(); await closed(page)
    one(trip, 400)
  },
  async 'late: an edit whose reply was lost, sent again as it is'(browser) {
    const { page, trip } = await open(browser)
    await fill(page); await send(page).click(); await closed(page)
    await edit(page, '350')
    page.fates.push('lost')
    await update(page).click(); await unsure(page)
    const { version } = ramen(trip)[0]
    await update(page).click(); await closed(page)
    one(trip, 350); check(ramen(trip)[0].version === version, 'written twice')
  },
  async 'late: changed on another phone, the input stays and the user decides'(browser) {
    const { page, trip } = await open(browser)
    await fill(page); await send(page).click(); await closed(page)
    await edit(page, '350')
    Object.assign(ramen(trip)[0], { amount: 999, version: 7 })
    await update(page).click()
    await page.getByRole('alert').filter({ hasText: /剛剛被改過.*現在是「拉麵」NT\$999.*你填的還沒有存進去/ }).waitFor()
    await page.waitForTimeout(1500); await shot(page, 'edit-blocked')
    await kept(page, '350'); one(trip, 999); await stayed(page)
    check(await page.getByRole('button', { name: /拉麵.*999/, includeHidden: true }).count() > 0, 'the list behind it is old')
    await update(page).click(); await closed(page); one(trip, 350)
  },
  async 'late: paid by somebody else and shared by many since: the message says so and fits the screen'(browser) {
    const { page, trip } = await open(browser)
    await fill(page); await send(page).click(); await closed(page)
    await edit(page, '350')
    const [row] = ramen(trip)
    const shares = { me: 1000, mei: 2000, dad: 1500, ...Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map(id => [id, 100])) }
    Object.assign(row, { amount: 5000, paid_by: 'mei', version: 7, expense_splits: Object.entries(shares).map(([user_id, amount]) => ({ expense_id: row.id, user_id, amount, approval_status: 'approved' })) })
    await update(page).click()
    const blocked = page.getByRole('alert').filter({ hasText: '不一樣的有' })
    await blocked.waitFor(); await page.waitForTimeout(1500)
    await blocked.scrollIntoViewIfNeeded(); await shot(page, 'edit-blocked-many')
    const words = await blocked.innerText()
    check(words.includes('現在是「拉麵」NT$5,000，付款人是張小美，分擔是你 NT$1,000、張小美 NT$2,000、爸爸 NT$1,500、另外 5 人共 NT$500。和你填的不一樣的有：金額、付款人、分擔。'), words)
    const box = await blocked.boundingBox()
    check(box.x >= 0 && box.x + box.width <= 390 && box.y >= 0 && box.y + box.height <= 845, `the message does not fit: ${JSON.stringify(box)}`)
    await stayed(page)
  },
  async 'late: deleted on another phone while editing, the input stays'(browser) {
    const { page, trip } = await open(browser)
    await fill(page); await send(page).click(); await closed(page)
    await edit(page, '350')
    trip.rows = trip.rows.filter(r => r.title !== '拉麵')
    await update(page).click()
    await page.getByRole('alert').filter({ hasText: '已經被刪除，這次改的沒有存' }).waitFor()
    await page.waitForTimeout(1500); await shot(page, 'edit-deleted')
    await kept(page, '350'); check(ramen(trip).length === 0, 'it is back'); await stayed(page)
  },
  async 'late: somebody who shared it left while editing: their part is not spread over the others'(browser) {
    const { page, trip } = await open(browser)
    await fill(page); await send(page).click(); await closed(page)
    const row = ramen(trip)[0]
    row.expense_splits = ['me', 'dad'].map(user_id => ({ expense_id: row.id, user_id, amount: 150, approval_status: 'approved' }))
    await page.reload(); await page.waitForLoadState('networkidle')
    await edit(page, '350')
    // 爸爸 was merged into 張小美
    trip.left = 'dad'; row.version = 7; row.expense_splits[1].user_id = 'mei'
    await update(page).click()
    const blocked = page.getByRole('alert').filter({ hasText: '不一樣的有' })
    await blocked.waitFor(); await page.waitForTimeout(1500)
    check(/不一樣的有：金額、分擔。/.test(await blocked.innerText()), await blocked.innerText())
    await update(page).click()
    await page.getByRole('alert').filter({ hasText: '有人已經不在帳本成員裡' }).waitFor()
    await shot(page, 'member-left'); one(trip)
    await page.getByRole('checkbox', { name: '張小美' }).check()
    await update(page).click(); await closed(page); one(trip, 350)
    const shares = ramen(trip)[0].expense_splits.map(s => `${s.user_id} ${s.amount}`).sort().join()
    check(shares === 'me 175,mei 175', shares)
  },
  async 'late: a deletion from before the edit deletes nothing'(browser) {
    const { page, trip, id } = await open(browser)
    await fill(page); await send(page).click(); await closed(page)
    await page.getByRole('button', { name: /拉麵/ }).first().click()
    const deliver = late(page, id)
    await page.getByRole('button', { name: '刪除費用' }).click(); await unsure(page)
    await page.getByRole('button', { name: '編輯費用' }).click()
    await page.fill('#ef-amount', '400'); await update(page).click(); await closed(page)
    await deliver(); one(trip, 400)
  },
  async 'late: deleting what was changed on another phone asks again'(browser) {
    const { page, trip } = await open(browser)
    await fill(page); await send(page).click(); await closed(page)
    await page.getByRole('button', { name: /拉麵/ }).first().click()
    Object.assign(ramen(trip)[0], { amount: 999, version: 7 })
    const press = () => page.getByRole('button', { name: '刪除費用' }).click()
    await press(); await page.getByRole('alert').filter({ hasText: /現在是「拉麵」NT\$999，所以沒有刪除/ }).waitFor()
    await shot(page, 'delete-blocked'); one(trip, 999)
    await press(); await page.getByRole('dialog').waitFor({ state: 'detached' })
    check(ramen(trip).length === 0, 'still there')
  },
  async 'late: a rejection does not turn a confirmed settlement around'(browser) {
    const { page, trip, id } = await open(browser, '/review')
    const status = () => trip.pending[0].expense_splits[0].approval_status
    const deliver = late(page, id)
    await page.getByRole('button', { name: '拒絕' }).click(); await unsure(page)
    await page.getByRole('button', { name: '確認收款' }).click()
    await page.getByText('沒有待確認的還款').waitFor()
    const told = await deliver()
    check(status() === 'approved', `now ${status()}`); check(/已經確認收款/.test(told.error), `the late one was told ${JSON.stringify(told)}`)
  },
  async 'late: answering what was answered already says what it is'(browser) {
    for (const [now, press, words] of [['approved', '拒絕', '已經確認收款，沒有改成拒絕'], ['rejected', '確認收款', '已經被拒絕，沒有改成確認'], [null, '確認收款', '已經不在了']]) {
      const { page, trip } = await open(browser, '/review')
      if (now) trip.pending[0].expense_splits[0].approval_status = now
      else trip.pending = []
      await page.getByRole('button', { name: press }).click()
      await page.getByRole('alert').filter({ hasText: words }).waitFor()
      await page.getByText('沒有待確認的還款').waitFor()
      await page.waitForTimeout(500); await shot(page, `answered-${now}`)
      check(await page.getByRole('alert').filter({ hasText: words }).isVisible(), 'the message is gone'); await stayed(page)
      check(!now || trip.pending[0].expense_splits[0].approval_status === now, 'changed all the same')
    }
  },
  async 'late: a new ledger, reply lost, sent again'(browser) {
    const { page, trip, id } = await open(browser, '/trips/new')
    await nameLedger(page)
    page.fates.push('lost')
    await create(page).click(); await page.getByText('不確定有沒有建立').waitFor()
    await shot(page, 'ledger-unsure')
    await create(page).click(); await page.waitForURL(new RegExp(`/trips/${id}-1$`))
    check(trip.ledgers.length === 1, `ledgers: ${trip.ledgers}`)
  },
  async 'late: a new ledger arrives after the second try, also when the page was loaded again'(browser) {
    for (const reload of [false, true]) {
      const { page, trip, id } = await open(browser, '/trips/new')
      await nameLedger(page)
      const deliver = late(page, id)
      await create(page).click(); await page.getByText('不確定有沒有建立').waitFor()
      if (reload) {
        await page.reload(); await page.waitForLoadState('networkidle')
        check(await page.inputValue('#new-trip-name') === '東京', 'the name is gone')
      }
      await create(page).click(); await page.waitForURL(new RegExp(`/trips/${id}-1$`))
      await deliver()
      check(trip.ledgers.length === 1, `ledgers: ${trip.ledgers}`)
    }
  },
  async 'late: a new ledger, renamed after the reply was lost: opens the one there is, or makes another'(browser) {
    const { page, trip, id } = await open(browser, '/trips/new')
    await nameLedger(page)
    page.fates.push('lost')
    await create(page).click(); await page.getByText('不確定有沒有建立').waitFor()
    await page.fill('#new-trip-name', '大阪'); await create(page).click()
    await page.getByText('前一次送出的已經建立好了，這次改的沒有存').waitFor()
    await shot(page, 'ledger-changed')
    check(await page.inputValue('#new-trip-name') === '大阪', 'the input is gone'); check(trip.ledgers.length === 1, `ledgers: ${trip.ledgers}`)
    await page.getByRole('button', { name: '打開那本帳本' }).click(); await page.waitForURL(new RegExp(`/trips/${id}-1$`))
  },
  async 'late: two ledgers with the same name on purpose'(browser) {
    const { page, trip } = await open(browser, '/trips/new')
    for (const count of [1, 2]) {
      if (count === 2) { await page.goto(`${APP}/trips/new`); await page.waitForLoadState('networkidle') }
      await nameLedger(page); await create(page).click(); await page.waitForURL(new RegExp(`-${count}$`))
      check(trip.ledgers.length === count, `ledgers: ${trip.ledgers}`)
    }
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
  const jobs = ENGINES.flatMap(([engine]) => Object.keys(TESTS).filter(name => !ONLY || new RegExp(ONLY).test(name)).map(name => ({ engine, name })))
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
