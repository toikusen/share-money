/**
 * Browser regression test: after recording, confirming, rejecting or deleting,
 * the page shows the new state without a reload and without Realtime.
 *
 * npm run test:browser          (10 rounds of every flow)
 * npm run test:browser -- 3     (3 rounds)
 *
 * Runs headless against a production build and an in-memory Supabase stand-in;
 * the bug never shows in jsdom or `next dev`. It rebuilds .next with stand-in
 * settings, so run `npm run build` again before using .next for anything else.
 * SKIP_BUILD=1 reuses a .next this test built earlier. Needs a Chromium: run
 * `npx playwright-core install chromium-headless-shell` once.
 */
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import http from 'node:http'
import { chromium } from 'playwright-core'
import { countOf, restAnswer } from '../fake-ledger.mjs'
import { endWithMe } from './leave-nothing.mjs'

const ROUNDS = Number(process.argv[2] ?? 10)
const APP_PORT = Number(process.env.APP_PORT ?? 3277)
const API_PORT = Number(process.env.API_PORT ?? 54477)
const APP = `http://localhost:${APP_PORT}`
const UPDATE_MS = 5000
const NAMES = { me: '林小華', friend: '張小美' }
const MEMBERS = Object.keys(NAMES)

// ---------- In-memory Supabase ----------

/** @type {Map<string, { rows: any[], writes: number }>} one ledger per test round */
const trips = new Map()
let nextId = 0

const record = (kind, title, paidBy, owedBy, amount, status) => {
  const id = `${kind}-${++nextId}`
  return {
    id, kind, title, amount, currency: 'TWD', paid_by: paidBy, created_by: paidBy, note: null, version: 1,
    paid_at: new Date().toISOString(), created_at: new Date().toISOString(), payer: { id: paidBy, display_name: NAMES[paidBy] },
    expense_splits: [{ expense_id: id, user_id: owedBy, amount, approval_status: status }],
  }
}

/** I owe my friend 2,000, and they say they paid me back three times. */
const seed = () => ({
  writes: 0,
  rows: [
    record('expense', '住宿', 'friend', 'me', 2000, 'approved'),
    record('expense', '我付的晚餐', 'me', 'me', 300, 'approved'),
  ],
  pending: [100, 200, 300].map(amount => record('settlement', '還款', 'friend', 'me', amount, 'pending')),
})

/** Writes land after a delay, so the in-flight state is observable. */
const WRITES = {
  record_settlement: (trip, a) => {
    trip.rows.push(record('settlement', '還款', a.p_from_user, a.p_to_user, a.p_amount, 'pending'))
    return { status: 'created', actor: 'me' }
  },
  answer_settlement: (trip, a) => {
    trip.pending = trip.pending.filter(r => r.id !== a.p_expense_id)
    return { status: a.p_accept ? 'approved' : 'rejected', changed: true }
  },
  drop_expense: (trip, a) => {
    const before = trip.rows.find(r => r.id === a.p_expense_id)
    trip.rows = trip.rows.filter(r => r !== before)
    return { status: 'deleted', actor: 'me', before }
  },
}

function answer(req, url, body, table) {
  const single = (req.headers.accept ?? '').includes('vnd.pgrst.object')
  // The session's email carries the ledger id, so rounds never share data.
  const tripId = JSON.parse(Buffer.from(req.headers.authorization.split('.')[1], 'base64url')).email.split('@')[0]
  if (url.pathname === '/auth/v1/user') return { id: 'me', aud: 'authenticated', role: 'authenticated', email: `${tripId}@example.com` }
  const trip = trips.get(tripId)
  switch (table) {
    case 'trips':
      return { id: tripId, name: '測試帳本', type: 'travel', created_by: 'friend', foreign_currency: null, exchange_rate: null, invite_token: 'x', start_date: null, end_date: null }
    case 'trip_members':
      return MEMBERS.map(id => ({ user_id: id, profiles: { id, display_name: NAMES[id], offline_trip_id: null } }))
    case 'expenses':
      return single ? { amount: 1, currency: 'TWD', trip_id: tripId, created_by: 'me' } : trip.rows
    case 'expense_splits':
      return trip.pending.map(r => ({ settlement: { ...r, trip_id: tripId, trip: { name: '測試帳本' }, payer: { display_name: NAMES.friend } } }))
    case 'profiles':
      return single ? { display_name: NAMES.me } : []
    default: {
      const write = WRITES[table.replace('rpc/', '')]
      if (!write) return []
      trip.writes++
      if (tripId.includes('fail')) return { failure: true }
      return write(trip, body) ?? null
    }
  }
}

const api = http.createServer(async (req, res) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  const url = new URL(req.url, 'http://api')
  // Any other path, the Realtime socket included, is refused.
  if (!url.pathname.startsWith('/rest/') && !url.pathname.startsWith('/auth/')) { res.writeHead(404).end(); return }
  const isWrite = Object.keys(WRITES).some(name => url.pathname.endsWith(`/${name}`))
  if (isWrite) await new Promise(resolve => setTimeout(resolve, 250))
  const result = restAnswer(url, table => answer(req, url, raw ? JSON.parse(raw) : {}, table))
  const failed = result?.failure === true
  res.writeHead(failed ? 400 : 200, { 'content-type': 'application/json', ...countOf(result) })
  res.end(JSON.stringify(failed ? { code: 'P0001', message: 'write refused' } : result))
})

// ---------- Helpers ----------

function check(condition, message) {
  if (!condition) throw new Error(message)
}

function sessionCookie(tripId) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  const exp = Math.floor(Date.now() / 1000) + 86_400
  const claims = { sub: 'me', exp, aud: 'authenticated', role: 'authenticated', email: `${tripId}@example.com` }
  return 'base64-' + encode({
    access_token: `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(claims)}.c2ln`,
    refresh_token: 'r', expires_in: 86_400, expires_at: exp, token_type: 'bearer', user: { id: 'me' },
  })
}

/** Opens `path` as me, on a ledger of its own, and marks the page to detect reloads. */
async function openPage(browser, tripId, path) {
  trips.set(tripId, seed())
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' })
  await context.addCookies([{ name: 'sb-localhost-auth-token', value: sessionCookie(tripId), domain: 'localhost', path: '/' }])
  const page = await context.newPage()
  page.setDefaultTimeout(UPDATE_MS)
  await page.goto(APP + path)
  await page.waitForLoadState('networkidle')
  await page.evaluate(() => { window.notReloaded = true })
  return page
}

const text = async page => (await page.locator('main').innerText()).replace(/\s+/g, ' ')

// ---------- Flows ----------

const FLOWS = {
  async record(browser, tripId) {
    const page = await openPage(browser, tripId, `/trips/${tripId}/balance`)
    check((await text(page)).includes('2,000'), 'starts at 2,000')
    await page.getByRole('button', { name: '記錄我已付款' }).click()
    await page.fill('#settle-amount', '500')
    // Read the page in the very mutation that removes the form.
    const whenClosed = page.evaluate(() => new Promise(resolve => {
      const observer = new MutationObserver(() => {
        if (document.querySelector('[role=dialog]')) return
        observer.disconnect()
        resolve(document.querySelector('main').innerText)
      })
      observer.observe(document.body, { childList: true, subtree: true })
    }))
    await page.locator('[role=dialog] button[type=submit]').dblclick()
    check(await page.locator('[role=dialog] button[type=submit]').isDisabled(), 'submit is disabled while sending')
    await page.getByText('剩餘', { exact: true }).waitFor()
    const closed = await whenClosed
    check(/剩餘/.test(closed) && /1,500/.test(closed) && /待確認/.test(closed), `form closed before the new amounts: ${closed}`)
    await page.getByRole('button', { name: '記錄我已付款' }).click()
    check(await page.inputValue('#settle-amount') === '1500', 'the button suggests the remaining amount')
    return page
  },

  async recordFails(browser, tripId) {
    const page = await openPage(browser, tripId, `/trips/${tripId}/balance`)
    await page.getByRole('button', { name: '記錄我已付款' }).click()
    await page.locator('[role=dialog] button[type=submit]').dblclick()
    await page.locator('[role=dialog]').getByText('write refused').waitFor()
    await page.locator('[role=dialog] button[type=submit]:enabled').waitFor()
    const shown = await text(page)
    check(shown.includes('2,000') && !shown.includes('剩餘'), 'amounts stay as they were')
    return page
  },

  confirm: (browser, tripId) => review(browser, tripId, '確認收款'),
  reject: (browser, tripId) => review(browser, tripId, '拒絕'),

  async confirmFails(browser, tripId) {
    const page = await openPage(browser, tripId, '/review')
    await page.getByRole('button', { name: '確認收款' }).first().dblclick()
    await page.getByText('write refused').waitFor()
    await page.locator('main button:enabled').first().waitFor()
    check((await text(page)).includes('3 筆'), 'every row is still there')
    return page
  },

  async deleteExpense(browser, tripId) {
    const page = await openPage(browser, tripId, `/trips/${tripId}`)
    await page.getByRole('button', { name: /我付的晚餐/ }).click()
    page.on('dialog', box => box.accept())
    await page.getByRole('dialog').getByRole('button', { name: '刪除費用' }).dblclick()
    await page.getByText('我付的晚餐').first().waitFor({ state: 'detached' })  // in the list and in the details
    return page
  },
}

async function review(browser, tripId, label) {
  const page = await openPage(browser, tripId, '/review')
  await page.getByText('3 筆', { exact: true }).waitFor()
  await page.getByRole('button', { name: label }).first().dblclick()
  check(await page.locator('main button:enabled').count() === 0, 'no row can be pressed while sending')
  await page.getByText('2 筆', { exact: true }).waitFor()
  check(await page.getByRole('button', { name: label }).count() === 2, 'the handled row is gone')
  await page.locator('main button:enabled').first().waitFor()
  return page
}

// ---------- Run ----------

const env = {
  ...process.env,
  NEXT_PUBLIC_SUPABASE_URL: `http://localhost:${API_PORT}`,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'stand-in',
  NEXT_PUBLIC_SITE_URL: APP,
  // Empty keeps push notifications and ads off whatever the shell has set.
  SUPABASE_SERVICE_ROLE_KEY: '',
  NEXT_PUBLIC_ADSENSE_CLIENT: '',
  NEXT_TELEMETRY_DISABLED: '1',
}
const NEXT = 'node_modules/next/dist/bin/next'

if (!process.env.SKIP_BUILD) {
  const build = spawnSync(process.execPath, [NEXT, 'build'], { env, encoding: 'utf8' })
  if (build.status !== 0) { console.error(build.stdout, build.stderr); process.exit(1) }
}

let failures = 0
let app
let browser
try {
  api.listen(API_PORT, 'localhost')
  await once(api, 'listening')
  app = endWithMe(spawn(process.execPath, [NEXT, 'start', '-p', String(APP_PORT)], { env, stdio: ['ignore', 'pipe', 'ignore'] }))
  const exited = once(app, 'exit').then(() => { throw new Error('next start exited; is the port in use?') })
  const ready = (async () => { for await (const chunk of app.stdout) if (String(chunk).includes('Ready')) return })()
  await Promise.race([ready, exited])
  exited.catch(() => {})
  app.stdout.resume()
  browser = await chromium.launch({ headless: true })

  await Promise.all(Object.entries(FLOWS).map(async ([name, flow]) => {
    const errors = []
    for (let round = 1; round <= ROUNDS; round++) {
      const tripId = `${name.toLowerCase()}-${round}`
      try {
        const page = await flow(browser, tripId)
        check(await page.evaluate(() => window.notReloaded === true), 'the page was reloaded')
        check(trips.get(tripId).writes === 1, `sent ${trips.get(tripId).writes} writes`)
        await page.context().close()
      } catch (error) {
        errors.push(`round ${round}: ${error.message.split('\n')[0]}`)
      }
    }
    failures += errors.length
    console.log(`${errors.length ? 'FAIL' : 'PASS'} ${name} ${ROUNDS - errors.length}/${ROUNDS}`)
    if (errors.length) console.log(`     ${errors[0]}`)
  }))
} catch (error) {
  failures++
  console.error(error)
} finally {
  await browser?.close()
  app?.kill()
  api.close()
  api.closeAllConnections()
}
process.exit(failures ? 1 : 0)
