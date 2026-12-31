/**
 * Browser test for "a new version is out": an app that stays open through a
 * deploy offers the update, never reloads by itself, and gets the new version
 * when asked.
 *
 * node tests/browser/app-update.mjs                  (every flow, Chromium and WebKit)
 * node tests/browser/app-update.mjs formKept         (only the flows named)
 *
 * Runs headless against three production builds of this checkout, which differ
 * only in their version, behind a proxy that plays the deploy: it switches
 * builds, drops the connection or spoils the version file. Like
 * settlement-refresh.mjs it rebuilds .next with stand-in settings.
 * BUILDS_DIR=<empty folder> keeps the builds there and reuses them next time;
 * SHOTS_DIR=<folder> saves screenshots. Needs the browsers once:
 * `npx playwright-core install chromium-headless-shell webkit`.
 */
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { chromium, webkit } from 'playwright-core'
import { countOf, restAnswer } from '../fake-ledger.mjs'
import { endWithMe } from './leave-nothing.mjs'

const ONLY = process.argv.slice(2)
const API_PORT = Number(process.env.API_PORT ?? 54477)
const PORTS = { a: 3281, b: 3282, c: 3283 }
/** Flows running at once in each browser */
const LANES = 4
const TRIP = '/trips/t1'
const NEXT = path.resolve('node_modules/next/dist/bin/next')
const MINUTE = 60_000

// ---------- In-memory Supabase: one ledger, I owe my friend 2,000 ----------

const NAMES = { me: '林小華', friend: '張小美', guest: '媽媽' }
const at = '2026-01-02T03:04:05.000Z'

const expenses = (title, owed) => [{
  id: 'e1', kind: 'expense', title, amount: owed, currency: 'TWD', paid_by: 'friend', created_by: 'friend', note: null,
  paid_at: at, created_at: at, payer: { id: 'friend', display_name: NAMES.friend },
  expense_splits: [{ expense_id: 'e1', user_id: 'me', amount: owed, approval_status: 'approved' }],
}]

function answer(world, table, single) {
  switch (table) {
    case 'trips': {
      const trip = { id: 't1', name: '測試帳本', type: 'travel', created_by: 'me', foreign_currency: null, exchange_rate: null, invite_token: 'x', start_date: null, end_date: null, setting_versions: { rate: 0, name: 0, type: 0, dates: 0 } }
      return single ? trip : [trip]
    }
    case 'trip_members': return Object.keys(NAMES).map(id => ({ user_id: id, setting_versions: { manager: 0 }, profiles: { id, display_name: NAMES[id], offline_trip_id: id === 'guest' ? 't1' : null } }))
    case 'expenses': return single ? { amount: 1, currency: 'TWD', trip_id: 't1', created_by: 'me' } : expenses(world.lunchTitle, world.owed)
    case 'profiles': return single ? { display_name: NAMES.me, setting_versions: { name: 0 } } : []
    case 'rpc/trip_member_bindings': return world.bindings
    case 'rpc/unbind_member':
    case 'rpc/save_trip_manager':
    case 'rpc/preview_member_merge': return { failure: 'MEMBER_UNAVAILABLE' }
    case 'rpc/record_settlement': world.writes++; return { status: 'created', actor: 'me' }
    default: return []
  }
}

const api = http.createServer(async (req, res) => {
  for await (const chunk of req) void chunk
  const url = new URL(req.url, 'http://api'), { pathname } = url
  const world = worlds.get(emailIn(req.headers.authorization))
  // Nobody signed in, a preflight or the Realtime socket: refused.
  if (!world) { res.writeHead(401).end(); return }
  const result = pathname === '/auth/v1/user'
    ? { id: 'me', aud: 'authenticated', role: 'authenticated', email: world.email }
    : restAnswer(url, table => answer(world, table, (req.headers.accept ?? '').includes('vnd.pgrst.object')))
  const failure = result?.failure
  res.writeHead(failure ? 400 : 200, { 'content-type': 'application/json', ...countOf(result) })
  res.end(JSON.stringify(failure ? { code: 'P0001', message: failure } : result))
})

/** The session's email names the flow, so flows never share data. */
function emailIn(authorization) {
  try {
    return JSON.parse(Buffer.from(authorization.split('.')[1], 'base64url')).email
  } catch {
    return null
  }
}

function session(email) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  const exp = Math.floor(Date.now() / 1000) + 30 * 86_400
  const claims = { sub: 'me', exp, aud: 'authenticated', role: 'authenticated', email }
  return 'base64-' + encode({
    access_token: `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(claims)}.c2ln`,
    refresh_token: 'r', expires_in: 30 * 86_400, expires_at: exp, token_type: 'bearer', user: { id: 'me' },
  })
}

// ---------- The deploy: which build answers, and what goes wrong ----------

const SPOILED = {
  missing: [404, 'text/plain', 'Not found'],
  serverError: [500, 'application/json', '{"version":"other"}'],
  html: [200, 'text/html', '<!doctype html><title>Wi-Fi login</title>'],
  cutOff: [200, 'application/json', '{"version":"oth'],
  empty: [200, 'application/json', '{}'],
  nothing: [200, 'application/json', 'null'],
  wrongType: [200, 'application/json', '{"version":123}'],
  blank: [200, 'application/json', '{"version":""}'],
}

/** @type {Map<string, World>} one per running flow, by the email it signs in with */
const worlds = new Map()

/** One flow's app: its own address, its own ledger and its own deploys. */
class World {
  /** The builds that answer pages and /version; `spoil` replaces the version answer. */
  pages = 'a'
  version = 'a'
  down = false
  spoil = null
  /** Builds that served a whole page, in order: the proof of what the user got. */
  documents = []
  versionAsked = 0
  writes = 0
  lunchTitle = '午餐'
  owed = 2000
  bindings = []

  constructor(name) {
    this.name = name
    this.email = `${name.toLowerCase()}@example.com`
    worlds.set(this.email, this)
    this.proxy = http.createServer((req, res) => this.forward(req, res))
  }

  async listen() {
    this.proxy.listen(0, 'localhost')
    await once(this.proxy, 'listening')
    this.url = `http://localhost:${this.proxy.address().port}`
  }

  close() {
    this.proxy.close()
    this.proxy.closeAllConnections()
  }

  deploy(build) {
    this.pages = build
    this.version = build
  }

  forward(req, res) {
    if (this.down) { req.socket.destroy(); return }
    const isVersion = req.url.split('?')[0] === '/version'
    if (isVersion) {
      this.versionAsked++
      if (this.spoil === 'hang') return
      if (this.spoil) {
        const [status, type, body] = SPOILED[this.spoil]
        res.writeHead(status, { 'content-type': type }).end(body)
        return
      }
    }
    // Cloudflare serves public/offline.html at /offline; `next start` does not.
    const address = req.url === '/offline' ? '/offline.html' : req.url
    const build = isVersion ? this.version : this.pages
    if (req.method === 'GET' && (req.headers.accept ?? '').includes('text/html') && !req.headers.rsc) this.documents.push(build)
    const upstream = http.request({ port: PORTS[build], host: 'localhost', path: address, method: req.method, headers: req.headers }, reply => {
      res.writeHead(reply.statusCode, reply.headers)
      reply.pipe(res)
    })
    upstream.on('error', () => res.destroy())
    req.pipe(upstream)
  }
}

// ---------- Helpers ----------

function check(condition, message) {
  if (!condition) throw new Error(message)
}

const notice = page => page.getByRole('region', { name: '版本更新' })
const updateButton = page => notice(page).getByRole('button', { name: '更新', exact: true })
const serviceWorker = page => page.waitForFunction(() => navigator.serviceWorker.controller !== null)
const staleNote = page => page.getByRole('button', { name: '再試一次' })
const OLD_AMOUNTS = '有新版本，金額可能不是最新，關閉後按更新'
const settle = page => page.waitForTimeout(700)

/** Opens `url` on build A as a phone would, signed in unless told otherwise. */
async function open(world, browser, url, { signedIn = true, clock = true, askPush = false } = {}) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 })
  if (signedIn) await context.addCookies([{ name: 'sb-localhost-auth-token', value: session(world.email), domain: 'localhost', path: '/' }])
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  await page.addInitScript(ask => {
    if (ask) Object.defineProperty(Notification, 'permission', { get: () => 'default' })
    // Playwright's WebKit freezes for good when asked for a push subscription.
    else delete window.PushManager
  }, askPush)
  if (clock) await page.clock.install()
  await page.goto(world.url + url)
  await page.waitForLoadState('networkidle')
  await page.evaluate(() => { window.notReloaded = true })
  return page
}

/** Leaves the app for `away` ms and comes back, the way iOS resumes a kept page. */
async function comeBack(page, away = 2 * MINUTE) {
  const show = state => page.evaluate(value => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value })
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => value === 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
  }, state)
  await show('hidden')
  if (away) await page.clock.fastForward(away)
  await show('visible')
}

async function checkUntouched(world, page, when) {
  await settle(page)
  check(await page.evaluate(() => window.notReloaded === true).catch(() => false), `the page reloaded by itself ${when}`)
  check(world.documents.length === 1, `loaded ${world.documents.length} pages ${when}`)
}

async function checkQuiet(world, page, when) {
  await checkUntouched(world, page, when)
  check(await notice(page).count() === 0, `offered an update ${when}`)
}

/** Presses 更新 and checks for exactly one load, of `build`, on the same address, with the offer gone. */
async function pressUpdate(world, page, build, away) {
  const url = page.url()
  const loads = world.documents.length
  await updateButton(page).click()
  await page.waitForFunction(() => window.notReloaded === undefined && document.readyState === 'complete')
  await page.waitForLoadState('networkidle')
  await comeBack(page, away)
  await settle(page)
  check(world.documents.length === loads + 1, `更新 loaded ${world.documents.length - loads} pages`)
  check(world.documents.at(-1) === build, `更新 brought build ${world.documents.at(-1)}, not ${build}`)
  check(page.url() === url, `更新 moved from ${url} to ${page.url()}`)
  check(await notice(page).count() === 0, 'the offer is still there after updating')
}

/** Playwright's own time limit leaves out evaluate() and the clock. */
const tooSlow = name => new Promise((_resolve, reject) => {
  setTimeout(() => reject(new Error(`${name} took over a minute`)), MINUTE).unref()
})

async function shot(page, name) {
  if (process.env.SHOTS_DIR) await page.screenshot({ path: path.join(process.env.SHOTS_DIR, `${name}.png`) })
}

/** The list behind 「3 人含 1 位臨時成員」 */
const openMembers = page => page.getByRole('button', { name: /^\d+ 人/ }).click()

async function openPaymentForm(page) {
  await page.getByRole('button', { name: '記錄我已付款' }).click()
  await page.fill('#settle-amount', '777')
}

/** Someone else changes the ledger just when the version cannot be read; a payment is half filled in. */
async function returnToTrouble(world, browser, breakIt) {
  const page = await open(world, browser, `${TRIP}/balance`)
  await openPaymentForm(page)
  world.owed = 500
  breakIt()
  await comeBack(page)
  return page
}

/** The amounts behind the form are the new ones, the form is as it was, nothing reloaded. */
async function checkCaughtUp(world, page) {
  await page.locator('main').getByText('500', { exact: true }).first().waitFor()
  await staleNote(page).waitFor({ state: 'detached' })
  check(await page.inputValue('#settle-amount') === '777', 'the typed amount is gone')
  await checkUntouched(world, page, 'while catching up')
}

// ---------- Flows ----------

const FLOWS = {
  async update(world, browser) {
    const page = await open(world, browser, `${TRIP}/balance?from=home`)
    await serviceWorker(page)
    world.deploy('b')
    await comeBack(page)
    await notice(page).waitFor()
    await checkUntouched(world, page, 'after the deploy')
    check(await page.getByRole('status').filter({ hasText: '有新版本' }).count() === 1, 'screen readers are not told')
    // Scrolled to the end, the last thing on the page stays clear of the offer.
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
    const [content, offer] = [await page.locator('main').boundingBox(), await notice(page).boundingBox()]
    check(content.y + content.height <= offer.y, 'the offer covers the end of the page')
    for (const button of await notice(page).getByRole('button').all()) {
      const box = await button.boundingBox()
      check(box.width >= 44 && box.height >= 44, 'a button is too small to tap')
    }
    await shot(page, `${world.name}-offer`)
    await pressUpdate(world, page, 'b')
    await shot(page, `${world.name}-updated`)
    return page
  },

  async sameVersion(world, browser) {
    const page = await open(world, browser, `${TRIP}/balance`)
    await comeBack(page)
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await checkQuiet(world, page, 'on the same version')
    check(world.versionAsked > 0, 'never asked for the version')
    // The existing refresh on return must survive the new check in front of it.
    world.lunchTitle = '換過的午餐'
    await page.goto(`${world.url}${TRIP}`)
    world.lunchTitle = '再換過的午餐'
    await page.waitForLoadState('networkidle')
    await comeBack(page)
    await page.getByText('再換過的午餐').first().waitFor()
    return page
  },

  async formKept(world, browser) {
    const page = await open(world, browser, `${TRIP}/balance`)
    await openPaymentForm(page)
    world.deploy('b')
    await comeBack(page)
    await checkUntouched(world, page, 'while a payment was being filled in')
    check(await page.inputValue('#settle-amount') === '777', 'the typed amount is gone')
    check(await notice(page).count() === 0, 'the offer shows over an open form')
    check(await page.getByText(/可能不是最新/).count() === 0, 'a new version alone puts a line in the form')
    await shot(page, `${world.name}-form`)
    await page.getByRole('dialog').getByRole('button', { name: '取消' }).click()
    await notice(page).waitFor()
    await pressUpdate(world, page, 'b')
    return page
  },

  async submitOnOldVersion(world, browser) {
    const page = await open(world, browser, `${TRIP}/balance`)
    await openPaymentForm(page)
    world.deploy('b')
    await comeBack(page)
    await checkUntouched(world, page, 'before sending')
    const before = world.writes
    await page.locator('[role=dialog] button[type=submit]').click()
    await page.locator('[role=dialog]').waitFor({ state: 'detached' })
    await page.getByRole('button', { name: '記錄我已付款' }).waitFor()
    check(world.writes === before + 1, `sent ${world.writes - before} payments`)
    return page
  },

  async expenseForm(world, browser) {
    const page = await open(world, browser, TRIP)
    await page.getByRole('button', { name: '記一筆' }).first().click()
    const title = page.getByRole('dialog').locator('input[type=text], input:not([type])').first()
    await title.fill('打到一半')
    world.deploy('b')
    await comeBack(page)
    await checkUntouched(world, page, 'while an expense was being filled in')
    check(await title.inputValue() === '打到一半', 'the typed title is gone')
    check(await notice(page).count() === 0, 'the offer shows over an open form')
    return page
  },

  async cropper(world, browser) {
    const page = await open(world, browser, '/settings')
    await page.setInputFiles('input[type=file]', 'public/icon-512.png')
    const zoom = page.getByRole('dialog').getByRole('slider')
    await zoom.fill('2')
    world.deploy('b')
    await comeBack(page)
    await checkUntouched(world, page, 'while a photo was being cropped')
    check(await zoom.inputValue() === '2', 'the crop is gone')
    check(await notice(page).count() === 0, 'the offer shows over the cropper')
    await page.getByRole('dialog').getByRole('button', { name: '取消' }).click()
    await notice(page).waitFor()
    return page
  },

  /** The merge finds the ledger changed, which refreshes the page behind it. */
  async merge(world, browser) {
    const page = await open(world, browser, TRIP)
    await openMembers(page)
    await page.getByRole('button', { name: '媽媽（臨時成員）' }).click()
    await page.getByRole('button', { name: '這位已經用自己的帳號加入了' }).click()
    await page.getByRole('radio', { name: '張小美' }).check()
    world.deploy('b')
    await page.getByRole('button', { name: '下一步，看金額怎麼變' }).click()
    await page.getByRole('dialog').getByRole('alert').waitFor()
    await checkUntouched(world, page, 'while members were being merged')
    await comeBack(page)
    await checkUntouched(world, page, 'on return to a merge')
    check(await page.getByRole('dialog').getByRole('alert').count() === 1, 'the merge dialog is gone')
    check(await notice(page).count() === 0, 'the offer shows over the merge')
    return page
  },

  async unbind(world, browser) {
    world.bindings = [{ user_id: 'friend', offline_name: '小美', merged: true, can_undo: true }]
    const page = await open(world, browser, TRIP)
    await openMembers(page)
    await page.getByRole('button', { name: '張小美（綁定自「小美」）' }).click()
    await page.getByRole('button', { name: '復原合併' }).click()
    world.deploy('b')
    await page.getByRole('button', { name: '把「小美」分開' }).click()
    await page.getByRole('dialog').getByRole('alert').waitFor()
    await checkUntouched(world, page, 'when a merge could not be undone')
    check(await page.getByRole('dialog').getByRole('alert').count() === 1, 'the message is gone')
    return page
  },

  async inlineForm(world, browser) {
    const page = await open(world, browser, '/trips/new')
    world.deploy('b')
    await comeBack(page)
    await notice(page).waitFor()
    await shot(page, `${world.name}-page`)
    // Typing on the page itself puts the offer away: it lies over the form's button.
    await page.fill('input[name=name]', '打到一半')
    await notice(page).waitFor({ state: 'detached' })
    await comeBack(page)
    await checkQuiet(world, page, 'while a ledger was being created')
    check(await page.inputValue('input[name=name]') === '打到一半', 'the typed name is gone')
    return page
  },

  /** Once the page's own form is sent, there is nothing left to protect. */
  async inlineFormSent(world, browser) {
    const page = await open(world, browser, '/settings')
    await page.locator('input').first().fill('新名字')
    await page.locator('form').first().getByRole('button').click()
    await page.waitForLoadState('networkidle')
    await settle(page)
    world.deploy('b')
    await comeBack(page)
    await notice(page).waitFor()
    await checkUntouched(world, page, 'after saving a name')
    return page
  },

  async realtime(world, browser) {
    let send
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' })
    await context.addCookies([{ name: 'sb-localhost-auth-token', value: session(world.email), domain: 'localhost', path: '/' }])
    const page = await context.newPage()
    page.setDefaultTimeout(8000)
    await page.routeWebSocket(/\/realtime\//, ws => {
      ws.onMessage(raw => {
        const message = JSON.parse(raw)
        const array = Array.isArray(message)
        const [joinRef, ref, topic, event, payload] = array ? message : [message.join_ref, message.ref, message.topic, message.event, message.payload]
        const reply = (replyRef, name, body) => ws.send(JSON.stringify(array
          ? [joinRef, replyRef, topic, name, body]
          : { join_ref: joinRef, ref: replyRef, topic, event: name, payload: body }))
        if (event !== 'phx_join') { reply(ref, 'phx_reply', { status: 'ok', response: {} }); return }
        const changes = payload.config.postgres_changes.map((change, id) => ({ ...change, id: id + 1 }))
        reply(ref, 'phx_reply', { status: 'ok', response: { postgres_changes: changes } })
        send = () => reply(null, 'postgres_changes', { ids: [1], data: { schema: 'public', table: 'expenses', type: 'INSERT', commit_timestamp: at, columns: [], record: {}, errors: null } })
      })
    })
    await page.goto(`${world.url}${TRIP}`)
    await page.waitForLoadState('networkidle')
    await page.evaluate(() => { window.notReloaded = true })
    for (let i = 0; !send && i < 50; i++) await page.waitForTimeout(100)
    check(send, 'Realtime never connected')
    world.lunchTitle = '別人剛記的'
    send()
    await page.getByText('別人剛記的').first().waitFor()
    world.deploy('b')
    send()
    await notice(page).waitFor()
    await checkUntouched(world, page, 'when someone else recorded an expense')
    return page
  },

  /** 開啟通知 sits in the same place: the update goes first, then it comes back. */
  async oneAtATime(world, browser) {
    const page = await open(world, browser, TRIP, { askPush: true })
    const pushPrompt = page.getByText('開啟通知')
    await page.clock.fastForward(5000)
    await pushPrompt.waitFor()
    world.deploy('b')
    await comeBack(page)
    await notice(page).waitFor()
    check(!await pushPrompt.isVisible(), 'two prompts on top of each other')
    await notice(page).getByRole('button', { name: '先不更新' }).click()
    await pushPrompt.waitFor()
    return page
  },

  /** The connection is not back yet at the moment of return, as iOS often does. */
  async blip(world, browser) {
    const page = await returnToTrouble(world, browser, () => { world.down = true })
    await page.waitForTimeout(1500)
    check(await staleNote(page).count() === 0, 'a short gap already shows the note')
    world.down = false
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await checkCaughtUp(world, page)
    return page
  },

  /** No `online` event comes: the retry has to find out. */
  async versionRecovers(world, browser) {
    const page = await returnToTrouble(world, browser, () => { world.spoil = 'serverError' })
    await page.waitForTimeout(1000)
    world.spoil = null
    await checkCaughtUp(world, page)
    return page
  },

  async versionStaysBroken(world, browser) {
    const page = await returnToTrouble(world, browser, () => { world.spoil = 'serverError' })
    const form = page.getByRole('dialog')
    await form.getByText('資料可能不是最新').waitFor()
    check(await page.inputValue('#settle-amount') === '777', 'the typed amount is gone')
    await shot(page, `${world.name}-form`)
    // The retries end, the note stays.
    for (let i = 0; i < 8; i++) { await page.clock.fastForward(MINUTE); await page.waitForTimeout(150) }
    const asked = world.versionAsked
    check(asked <= 10, `asked ${asked} times`)
    await page.clock.fastForward(10 * MINUTE)
    await settle(page)
    check(world.versionAsked === asked, 'keeps asking for ever')
    await form.getByRole('button', { name: '再試一次' }).click()
    await settle(page)
    check(world.versionAsked === asked + 1, '再試一次 did not ask')
    await checkUntouched(world, page, 'while the version stays broken')
    // With the form closed the note moves to the page, clear of its last button.
    await form.getByRole('button', { name: '取消' }).click()
    const note = page.getByRole('region', { name: '資料狀態' })
    await note.waitFor()
    await settle(page)
    await shot(page, `${world.name}-page`)
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
    const [content, box] = [await page.locator('main').boundingBox(), await note.boundingBox()]
    check(content.y + content.height <= box.y, 'the note covers the end of the page')
    await openPaymentForm(page)
    world.spoil = null
    await form.getByRole('button', { name: '再試一次' }).click()
    await checkCaughtUp(world, page)
    return page
  },

  /** First no answer, then a new version: the amounts are still old, and the form must say so. */
  async paymentThenNew(world, browser) {
    const page = await returnToTrouble(world, browser, () => { world.spoil = 'serverError' })
    const form = page.getByRole('dialog')
    await form.getByText('資料可能不是最新').waitFor()
    world.spoil = null
    world.deploy('b')
    await form.getByText(OLD_AMOUNTS).waitFor()
    check(await staleNote(page).count() === 0, '再試一次 cannot help any more')
    check(await page.inputValue('#settle-amount') === '777', 'the typed amount is gone')
    await shot(page, `${world.name}-form`)
    // Coming back, or losing the connection again, does not take the words away.
    world.down = true
    await comeBack(page)
    await checkUntouched(world, page, 'with old amounts in the form')
    check(await form.getByText(OLD_AMOUNTS).isVisible(), 'the explanation is gone')
    world.down = false
    await form.getByRole('button', { name: '取消' }).click()
    await notice(page).waitFor()
    check(await page.getByText(/可能不是最新/).count() === 0, 'more than the offer at the bottom')
    await pressUpdate(world, page, 'b')
    check(await page.getByText(/可能不是最新/).count() === 0, 'still says so after updating')
    return page
  },

  /** The same, found by 再試一次 after the retries have ended. */
  async retryThenNew(world, browser) {
    const page = await returnToTrouble(world, browser, () => { world.spoil = 'serverError' })
    const form = page.getByRole('dialog')
    await form.getByText('資料可能不是最新').waitFor()
    for (let i = 0; i < 8; i++) { await page.clock.fastForward(MINUTE); await page.waitForTimeout(150) }
    const asked = world.versionAsked
    world.spoil = null
    world.deploy('b')
    await form.getByRole('button', { name: '再試一次' }).click()
    await form.getByText(OLD_AMOUNTS).waitFor()
    check(world.versionAsked === asked + 1, 'the button did not find it')
    await checkUntouched(world, page, 'after 再試一次')
    check(await form.getByText(OLD_AMOUNTS).isVisible(), 'the explanation is gone')
    check(await page.inputValue('#settle-amount') === '777', 'the typed amount is gone')
    return page
  },

  /** The first answer after a short gap is already the new version. */
  async blipThenNew(world, browser) {
    const page = await returnToTrouble(world, browser, () => { world.down = true })
    await page.waitForTimeout(500)
    check(await page.getByText(/可能不是最新/).count() === 0, 'a short gap already shows the note')
    world.deploy('b')
    world.down = false
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await page.getByRole('dialog').getByText(OLD_AMOUNTS).waitFor()
    check(await page.inputValue('#settle-amount') === '777', 'the typed amount is gone')
    await checkUntouched(world, page, 'when the first answer was a new version')
    return page
  },

  /** The new version answers before the page had said anything. */
  async expenseThenNew(world, browser) {
    const page = await open(world, browser, TRIP)
    await page.getByRole('button', { name: '記一筆' }).first().click()
    await page.fill('#ef-title', '打到一半')
    world.spoil = 'serverError'
    await comeBack(page)
    await page.waitForTimeout(500)
    world.spoil = null
    world.deploy('b')
    await page.getByRole('dialog').getByText(OLD_AMOUNTS).waitFor()
    check(await page.inputValue('#ef-title') === '打到一半', 'the typed title is gone')
    await checkUntouched(world, page, 'with old amounts behind the form')
    return page
  },

  /** The offer stays away from unsent input on the page itself; the explanation does not. */
  async inlineThenNew(world, browser) {
    const page = await open(world, browser, '/settings')
    await page.locator('#display_name').fill('打到一半')
    world.spoil = 'serverError'
    await comeBack(page)
    await staleNote(page).waitFor()
    world.spoil = null
    world.deploy('b')
    await page.getByText('有新版本，資料可能不是最新，填完再更新').last().waitFor()
    check(await notice(page).count() === 0, 'the offer lies over unsent input')
    check(await page.getByRole('button', { name: '更新', exact: true }).count() === 0, '更新 would throw the input away')
    check(await page.inputValue('#display_name') === '打到一半', 'the typed name is gone')
    await checkUntouched(world, page, 'with unsent input')
    return page
  },

  async dismissedThenNew(world, browser) {
    const page = await open(world, browser, `${TRIP}/balance`)
    world.spoil = 'serverError'
    await comeBack(page)
    await staleNote(page).waitFor()
    world.spoil = null
    world.deploy('b')
    await notice(page).getByRole('button', { name: '先不更新' }).click()
    const status = page.getByRole('region', { name: '資料狀態' })
    await status.getByText('有新版本，資料可能不是最新').waitFor()
    await page.getByRole('button', { name: '記錄我已付款' }).click()
    await page.getByRole('dialog').getByText(OLD_AMOUNTS).waitFor()
    await page.getByRole('dialog').getByRole('button', { name: '取消' }).click()
    await settle(page)
    await shot(page, `${world.name}-page`)
    await checkUntouched(world, page, 'after it was put off')
    await status.getByRole('button', { name: '更新', exact: true }).click()
    await page.waitForFunction(() => window.notReloaded === undefined && document.readyState === 'complete')
    check(world.documents.join() === 'a,b', `loaded ${world.documents}`)
    return page
  },

  /** A new version turns up while the page still waits: one notice, the offer. */
  async staleThenNew(world, browser) {
    const page = await open(world, browser, TRIP, { askPush: true })
    const pushPrompt = page.getByText('開啟通知')
    await page.clock.fastForward(5000)
    await pushPrompt.waitFor()
    world.spoil = 'serverError'
    await comeBack(page)
    await staleNote(page).waitFor()
    check(!await pushPrompt.isVisible(), 'two prompts on top of each other')
    world.spoil = null
    world.deploy('b')
    await page.getByRole('button', { name: '再試一次' }).click()
    await notice(page).waitFor()
    check(await staleNote(page).count() === 0, 'the note is still there next to the offer')
    check(!await pushPrompt.isVisible(), 'two prompts on top of each other')
    await checkUntouched(world, page, 'when the new version turned up')
    return page
  },

  /** A failed undo owes the page behind it a refresh too. */
  async unbindRecovers(world, browser) {
    world.bindings = [{ user_id: 'friend', offline_name: '小美', merged: true, can_undo: true }]
    const page = await open(world, browser, TRIP)
    await openMembers(page)
    await page.getByRole('button', { name: '張小美（綁定自「小美」）' }).click()
    await page.getByRole('button', { name: '復原合併' }).click()
    world.lunchTitle = '別人改過的'
    world.spoil = 'serverError'
    await page.getByRole('button', { name: '把「小美」分開' }).click()
    await page.getByRole('dialog').getByRole('alert').waitFor()
    await settle(page)
    world.spoil = null
    await page.getByText('別人改過的').first().waitFor({ state: 'attached' })
    check(await page.getByRole('dialog').getByRole('alert').count() === 1, 'the message is gone')
    await checkUntouched(world, page, 'after a failed undo')
    return page
  },

  async mergeRecovers(world, browser) {
    const page = await open(world, browser, TRIP)
    await openMembers(page)
    await page.getByRole('button', { name: '媽媽（臨時成員）' }).click()
    await page.getByRole('button', { name: '這位已經用自己的帳號加入了' }).click()
    await page.getByRole('radio', { name: '張小美' }).check()
    world.lunchTitle = '別人改過的'
    world.spoil = 'serverError'
    await page.getByRole('button', { name: '下一步，看金額怎麼變' }).click()
    await page.getByRole('dialog').getByRole('alert').waitFor()
    await settle(page)
    world.spoil = null
    await page.getByText('別人改過的').first().waitFor({ state: 'attached' })
    check(await page.getByRole('dialog').getByRole('alert').count() === 1, 'the merge dialog is gone')
    await checkUntouched(world, page, 'after a failed merge')
    return page
  },

  /** Setting a manager failed: the page behind may be old, the message must stay. */
  async managerFails(world, browser) {
    const page = await open(world, browser, TRIP)
    await page.getByRole('button', { name: '＋ 成員' }).click()
    await page.getByRole('menuitem', { name: /設定管理者/ }).click()
    world.deploy('b')
    await page.getByRole('dialog').getByText('一般成員').first().click()
    await page.getByRole('dialog').getByRole('alert').waitFor()
    await checkUntouched(world, page, 'when a manager could not be set')
    check(await page.getByRole('dialog').getByRole('alert').count() === 1, 'the message is gone')
    return page
  },

  async dismiss(world, browser) {
    const page = await open(world, browser, `${TRIP}/balance`)
    world.deploy('b')
    await comeBack(page)
    await notice(page).getByRole('button', { name: '先不更新' }).click()
    await page.clock.fastForward(31 * MINUTE)
    await checkQuiet(world, page, 'right after it was put off')
    await comeBack(page, 1000)
    await notice(page).waitFor()
    await checkUntouched(world, page, 'after it was put off')
    return page
  },

  async offline(world, browser) {
    const page = await open(world, browser, `${TRIP}/balance`)
    await openPaymentForm(page)
    world.down = true
    await comeBack(page)
    await checkQuiet(world, page, 'offline')
    check(await page.inputValue('#settle-amount') === '777', 'the typed amount is gone')
    await page.getByRole('dialog').getByRole('button', { name: '取消' }).click()
    world.down = false
    world.deploy('b')
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await notice(page).waitFor()
    // Losing the connection again must not swap the page for the offline one.
    world.down = true
    await updateButton(page).click()
    await notice(page).getByText('現在連不上').waitFor()
    await checkUntouched(world, page, 'when 更新 was pressed offline')
    world.down = false
    await pressUpdate(world, page, 'b')
    return page
  },

  async offlinePage(world, browser) {
    const page = await open(world, browser, `${TRIP}/balance`)
    await serviceWorker(page)
    world.deploy('b')
    await comeBack(page)
    await notice(page).waitFor()
    await pressUpdate(world, page, 'b')
    world.down = true
    await page.goto(`${world.url}/trips`)
    await page.getByText('目前無法連線').waitFor()
    return page
  },

  async unreadable(world, browser) {
    const page = await open(world, browser, `${TRIP}/balance`)
    await openPaymentForm(page)
    for (const spoil of Object.keys(SPOILED)) {
      world.spoil = spoil
      const asked = world.versionAsked
      await comeBack(page)
      await checkQuiet(world, page, `with a bad version answer (${spoil})`)
      check(world.versionAsked > asked, `did not ask again (${spoil})`)
    }
    world.spoil = null
    world.deploy('b')
    await comeBack(page)
    await page.getByRole('dialog').getByRole('button', { name: '取消' }).click()
    await notice(page).waitFor()
    return page
  },

  async timeout(world, browser) {
    const page = await open(world, browser, `${TRIP}/balance`)
    world.spoil = 'hang'
    await comeBack(page)
    await settle(page)
    await page.clock.fastForward(20_000)
    await checkQuiet(world, page, 'with no answer')
    world.spoil = null
    world.deploy('b')
    await comeBack(page)
    await notice(page).waitFor()
    await checkUntouched(world, page, 'after a timeout')
    return page
  },

  async halfDeployed(world, browser) {
    const page = await open(world, browser, `${TRIP}/balance`, { clock: false }) // the fake clock hides how a page was loaded
    world.version = 'b' // the new version is announced, pages still come from the old one
    await comeBack(page, 0)
    await notice(page).waitFor()
    await updateButton(page).click()
    await page.waitForFunction(() => window.notReloaded === undefined && document.readyState === 'complete')
    await notice(page).waitFor() // still old, and says so
    await settle(page)
    check(world.documents.join() === 'a,a', `reloaded in a loop: ${world.documents}`)
    await page.evaluate(() => { window.notReloaded = true })
    world.deploy('b')
    await pressUpdate(world, page, 'b', 0)
    return page
  },

  async twoDeploys(world, browser) {
    const page = await open(world, browser, `${TRIP}/balance`)
    world.deploy('b')
    await comeBack(page)
    await notice(page).waitFor()
    world.deploy('c')
    await pressUpdate(world, page, 'c')
    await page.evaluate(() => { window.notReloaded = true })
    world.deploy('a') // a rollback is a new version too
    await comeBack(page)
    await notice(page).waitFor()
    await pressUpdate(world, page, 'a')
    return page
  },

  async leftOpen(world, browser) {
    const page = await open(world, browser, `${TRIP}/balance`)
    world.deploy('b')
    await page.clock.fastForward(31 * MINUTE)
    await notice(page).waitFor()
    await checkUntouched(world, page, 'while left open')
    return page
  },

  async signedOut(world, browser) {
    const page = await open(world, browser, '/login', { signedIn: false })
    world.deploy('b')
    await comeBack(page)
    await notice(page).waitFor()
    await checkUntouched(world, page, 'on the login page')
    await shot(page, `${world.name}-login`)
    await pressUpdate(world, page, 'b')
    return page
  },
}

// ---------- Run ----------

const temp = mkdtempSync(path.join(tmpdir(), 'app-update-'))
const buildsDir = process.env.BUILDS_DIR ?? temp

const env = {
  ...process.env,
  NEXT_PUBLIC_SUPABASE_URL: `http://localhost:${API_PORT}`,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'stand-in',
  NEXT_PUBLIC_SITE_URL: 'http://localhost',
  // Empty keeps push notifications and ads off whatever the shell has set.
  SUPABASE_SERVICE_ROLE_KEY: '',
  NEXT_PUBLIC_ADSENSE_CLIENT: '',
  NEXT_TELEMETRY_DISABLED: '1',
}

function build(name) {
  const dir = path.join(buildsDir, name)
  if (existsSync(path.join(dir, '.next/BUILD_ID'))) return
  // Two real builds never share a version: nothing here sets it.
  const result = spawnSync(process.execPath, [NEXT, 'build'], { env, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`next build failed\n${result.stdout}\n${result.stderr}`)
  mkdirSync(dir, { recursive: true })
  cpSync('.next', path.join(dir, '.next'), { recursive: true, filter: file => path.basename(file) !== 'cache', verbatimSymlinks: true })
  cpSync('public', path.join(dir, 'public'), { recursive: true })
  for (const file of ['next.config.ts', 'package.json', 'tsconfig.json']) cpSync(file, path.join(dir, file))
  symlinkSync(path.resolve('node_modules'), path.join(dir, 'node_modules'))
}

async function start(name) {
  const app = endWithMe(spawn(process.execPath, [NEXT, 'start', path.join(buildsDir, name), '-p', String(PORTS[name])], { env, stdio: ['ignore', 'pipe', 'ignore'] }))
  apps.push(app)
  const exited = once(app, 'exit').then(() => { throw new Error('next start exited; is the port in use?') })
  const ready = (async () => { for await (const chunk of app.stdout) if (String(chunk).includes('Ready')) return })()
  await Promise.race([ready, exited])
  exited.catch(() => {})
  app.stdout.resume()
}

const apps = []
let failures = 0
try {
  const flows = Object.entries(FLOWS).filter(([name]) => ONLY.length === 0 || ONLY.includes(name))
  if (flows.length === 0) throw new Error(`no flow called ${ONLY}`)
  for (const name of Object.keys(PORTS)) build(name)
  api.listen(API_PORT, 'localhost')
  await Promise.all([once(api, 'listening'), ...Object.keys(PORTS).map(start)])

  await Promise.all([chromium, webkit].map(async engine => {
    const browser = await engine.launch({ headless: true })
    const waiting = [...flows]
    await Promise.all(Array.from({ length: LANES }, async () => {
      for (let next = waiting.shift(); next; next = waiting.shift()) {
        const [name, flow] = next
        const world = new World(`${engine.name()}-${name}`)
        try {
          await world.listen()
          const page = await Promise.race([flow(world, browser), tooSlow(name)])
          await page.context().close()
          console.log(`PASS ${engine.name()} ${name}`)
        } catch (error) {
          failures++
          console.log(`FAIL ${engine.name()} ${name}\n     ${error.message.split('\n')[0]}\n     ${error.stack.match(/app-update\.mjs:\d+/)?.[0] ?? ''}`)
        } finally {
          world.close()
        }
      }
    }))
    await browser.close()
  }))
} catch (error) {
  failures++
  console.error(error)
} finally {
  for (const app of apps) app.kill()
  api.close()
  api.closeAllConnections()
  rmSync(temp, { recursive: true, force: true })
}
process.exit(failures ? 1 : 0)
