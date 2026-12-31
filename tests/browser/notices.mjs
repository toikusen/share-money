/**
 * Browser test for SHARE-NOTIFY-1: what other people's phones are sent when I
 * change or delete an expense or confirm the last repayment, through the real
 * server, down to the encrypted request. The page never waits for a phone.
 *
 *   node tests/browser/notices.mjs
 *
 * Headless, with its own in-memory Supabase and push service on localhost; no
 * real push service is reached. Always makes its own build: the public push key
 * becomes part of it, and has to match the private one made up here.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createDecipheriv, createECDH, generateKeyPairSync, hkdfSync, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import http from 'node:http'
import { chromium } from 'playwright-core'
import { countOf, restAnswer } from '../fake-ledger.mjs'
import { endWithMe } from './leave-nothing.mjs'

const APP_PORT = Number(process.env.APP_PORT ?? 3277)
const API_PORT = Number(process.env.API_PORT ?? 54477)
const PUSH_PORT = Number(process.env.PUSH_PORT ?? 54478)
const APP = `http://localhost:${APP_PORT}`
const PEOPLE = { me: '林小華', mei: '張小美', ming: '陳小明', dad: '爸爸', gone: '已刪除使用者' }

function check(condition, message) { if (!condition) throw new Error(message) }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// ---------- Push service: everybody has one phone ----------

const phones = Object.fromEntries(Object.keys(PEOPLE).map(id => {
  const keys = createECDH('prime256v1')
  return [id, { keys, publicKey: keys.generateKeys(), auth: randomBytes(16) }]
}))
let received = []
/** While set, phones take the request and do not answer it. */
let silence = null

/** What the phone shows: the older "aesgcm" web push encryption, one record. */
function decrypt(phone, headers, body) {
  const field = (header, name) => Buffer.from(header.match(new RegExp(`${name}=([^;,]+)`))[1], 'base64url')
  const sender = field(headers['crypto-key'], 'dh')
  const sized = key => Buffer.concat([Buffer.from([0, key.length]), key])
  const info = kind => Buffer.concat([Buffer.from(`Content-Encoding: ${kind}\0P-256\0`), sized(phone.publicKey), sized(sender)])
  const secret = Buffer.from(hkdfSync('sha256', phone.keys.computeSecret(sender), phone.auth, 'Content-Encoding: auth\0', 32))
  const derive = (kind, length) => Buffer.from(hkdfSync('sha256', secret, field(headers.encryption, 'salt'), info(kind), length))
  const open = createDecipheriv('aes-128-gcm', derive('aesgcm', 16), derive('nonce', 12))
  open.setAuthTag(body.subarray(-16))
  const padded = Buffer.concat([open.update(body.subarray(0, -16)), open.final()])
  return JSON.parse(padded.subarray(2 + padded.readUInt16BE(0)))
}
const pushService = http.createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const to = req.url.slice(1)
  received.push({ to, ttl: req.headers.ttl, ...decrypt(phones[to], req.headers, Buffer.concat(chunks)) })
  await silence
  res.writeHead(201).end()
})

// ---------- In-memory Supabase ----------

let rows = []
let seq = 0
const record = (kind, title, paidBy, createdBy, shares, status = 'approved') => {
  const id = `r${++seq}`
  const at = `2026-01-01T00:00:${String(seq % 60).padStart(2, '0')}.000Z`
  return {
    id, trip_id: 't1', kind, title, currency: 'TWD', paid_by: paidBy, created_by: createdBy, note: null, version: 1, paid_at: at, created_at: at,
    amount: Object.values(shares).reduce((a, b) => a + b, 0), payer: { id: paidBy, display_name: PEOPLE[paidBy] },
    expense_splits: Object.entries(shares).map(([user_id, amount]) => ({ expense_id: id, user_id, amount, approval_status: status })),
  }
}
const trip = { id: 't1', name: '東京', type: 'travel', created_by: 'me', foreign_currency: null, exchange_rate: null, invite_token: 'x', start_date: null, end_date: null }
const profile = id => ({ id, display_name: PEOPLE[id], offline_trip_id: id === 'dad' ? 't1' : null, deleted_at: id === 'gone' ? '2026-01-01T00:00:00Z' : null })
const copy = value => structuredClone(value)

/** The writes, each under its name since 0035 and the one before it, so that the website from before can save too. */
function write(name, a) {
  const row = rows.find(r => r.id === a.p_expense_id)
  const before = row && copy(row)
  switch (name) {
    case 'save_expense': case 'change_expense':
      Object.assign(row, { title: a.p_title, amount: a.p_amount, currency: a.p_currency, paid_by: a.p_paid_by, paid_at: a.p_paid_at, version: row.version + 1 })
      row.expense_splits = a.p_splits.map(s => ({ ...s, expense_id: row.id, approval_status: 'approved' }))
      return { status: 'saved', actor: 'me', before, after: copy(row) }
    case 'drop_expense': case 'remove_expense':
      rows = rows.filter(r => r !== row)
      return before ? { status: 'deleted', actor: 'me', before } : null
    case 'answer_settlement': case 'confirm_settlement':
      row.expense_splits[0].approval_status = 'approved'
      return { status: 'approved', changed: true, actor: 'me', record: copy(row), ledger: { ...trip, records: copy(rows) } }
    default: return []
  }
}
function answer(table, query, body, single) {
  switch (table) {
    case 'trips': return trip
    case 'trip_members': return Object.keys(PEOPLE).map(id => ({ trip_id: 't1', user_id: id, joined_at: '2026-01-01T00:00:00Z', is_manager: false, profiles: profile(id) }))
    case 'expenses': return single ? rows.find(r => `eq.${r.id}` === query.get('id')) : [...rows].reverse()
    case 'expense_splits': return rows.filter(r => r.kind === 'settlement' && r.expense_splits.some(s => s.user_id === 'me' && s.approval_status === 'pending')).map(r => ({ settlement: { ...r, trip, payer: r.payer } }))
    case 'profiles': return single ? profile('me') : [profile('dad')]
    case 'push_subscriptions': {
      const asked = query.get('user_id')?.match(/^in\.\((.*)\)$/)?.[1].split(',').map(id => id.replaceAll('"', '')) ?? []
      return asked.map(id => ({ id: `phone-${id}`, user_id: id, endpoint: `http://localhost:${PUSH_PORT}/${id}`, p256dh: phones[id].publicKey.toString('base64url'), auth: phones[id].auth.toString('base64url') }))
    }
    default: return table.startsWith('rpc/') ? write(table.slice(4), body) : []
  }
}
const api = http.createServer(async (req, res) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  const url = new URL(req.url, 'http://api'), { pathname, searchParams } = url
  if (!pathname.startsWith('/rest/') && !pathname.startsWith('/auth/')) { res.writeHead(404).end(); return }
  const result = pathname.startsWith('/auth/') ? { id: 'me', aud: 'authenticated', role: 'authenticated', email: 'me@example.com' }
    : restAnswer(url, table => answer(table, searchParams, raw ? JSON.parse(raw) : {}, (req.headers.accept ?? '').includes('pgrst.object')))
  res.writeHead(200, { 'content-type': 'application/json', ...countOf(result) }).end(JSON.stringify(result ?? null))
})
function sessionCookie() {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  const exp = Math.floor(Date.now() / 1000) + 86_400
  const claims = { sub: 'me', exp, aud: 'authenticated', role: 'authenticated', email: 'me@example.com' }
  return 'base64-' + encode({ access_token: `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(claims)}.c2ln`, refresh_token: 'r', expires_in: 86_400, expires_at: exp, token_type: 'bearer', user: { id: 'me' } })
}

// ---------- Tests, one after the other: they share the ledger ----------

async function open(browser, where) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block', reducedMotion: 'reduce' })
  await context.addCookies([{ name: 'sb-localhost-auth-token', value: sessionCookie(), domain: 'localhost', path: '/' }])
  await context.addInitScript(() => localStorage.setItem('push-prompt-dismissed', '1'))
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  page.on('dialog', box => box.accept())
  await page.goto(APP + where, { timeout: 60_000 })
  await page.waitForLoadState('networkidle')
  return page
}
/** Notes what the page asks for from now on: paths and times only. Returns what to print. */
function timeline(page) {
  const from = Date.now(), seen = []
  const track = request => { seen.push({ request, at: Date.now() - from }) }
  const ended = request => { const entry = seen.find(x => x.request === request); if (entry) entry.took = Date.now() - from - entry.at }
  page.on('request', track); page.on('requestfinished', ended); page.on('requestfailed', ended)
  return () => seen.map(({ request, at, took }) => `${request.method()} ${new URL(request.url()).pathname} at ${at} ms, ${request.failure() ? 'failed after' : 'took'} ${took ?? '(no end)'} ms`)
}
/** Waits for the notices, then a little longer for one too many. */
async function told(expected) {
  for (let i = 0; i < 40 && received.length < Object.keys(expected).length; i++) await sleep(100)
  await sleep(700)
  const got = Object.fromEntries(received.map(n => [n.to, `${n.title}｜${n.body}`]))
  const sort = o => JSON.stringify(Object.entries(o).sort())
  check(received.length === Object.keys(expected).length && sort(got) === sort(expected), `sent ${JSON.stringify(received.map(n => [n.to, n.title, n.body]))}`)
  check(received.every(n => n.ttl === '259200' && n.url === '/trips/t1'), `kept for ${received.map(n => n.ttl)}, opens ${received.map(n => n.url)}`)
}
const edit = async page => {
  await page.getByRole('button', { name: /拉麵/ }).first().click()
  await page.getByRole('button', { name: '編輯費用' }).click()
}
const save = async page => {
  await page.locator('[role=dialog] button[type=submit]').click()
  await page.locator('#ef-title').waitFor({ state: 'detached' })
}

const TESTS = {
  async 'changed amount: saved while no phone answers, everybody in it is told once'(browser) {
    rows = [record('expense', '拉麵', 'me', 'me', { me: 200, mei: 200, ming: 200, dad: 200, gone: 200 })]
    const page = await open(browser, '/trips/t1')
    let answerNow
    silence = new Promise(resolve => { answerNow = resolve })
    await edit(page); await page.fill('#ef-amount', '1500')
    try {
      await save(page)
      for (let i = 0; i < 50 && received.length === 0; i++) await sleep(100)
    } finally { answerNow(); silence = null }
    const body = '費用有更動｜林小華 改了「拉麵」：總額從 NT$1,000 改成 NT$1,500，你的分攤從 NT$200 改成 NT$300'
    await told({ mei: body, ming: body })
  },
  async 'only the name changed, then saved again as it is: nobody is told'(browser) {
    rows = [record('expense', '拉麵', 'me', 'me', { me: 200, mei: 200 })]
    const page = await open(browser, '/trips/t1')
    await edit(page); await page.fill('#ef-title', '拉麵二'); await save(page)
    check(rows[0].title === '拉麵二', 'not saved')
    await edit(page); await save(page)
    await told({})
  },
  async 'deleted: says what it was'(browser) {
    rows = [record('expense', '拉麵', 'ming', 'me', { me: 200, mei: 300 })]
    const page = await open(browser, '/trips/t1')
    await page.getByRole('button', { name: /拉麵/ }).first().click()
    const requests = timeline(page)
    await page.getByRole('button', { name: '刪除費用' }).click()
    try {
      await page.getByRole('dialog').waitFor({ state: 'detached' })
    } catch (error) {
      // Failed once for a reason nobody found: say what it was waiting for
      const text = await page.getByRole('dialog').innerText({ timeout: 1000 }).catch(() => '(closed by now)')
      console.log(['the dialog says: ' + text.replace(/\s+/g, ' '), ...requests()].join('\n     '))
      throw error
    }
    await told({ mei: '費用已刪除｜林小華 刪除了「拉麵」NT$500，已不計入結算。你原本分攤 NT$300', ming: '費用已刪除｜林小華 刪除了「拉麵」NT$500，已不計入結算' })
  },
  async 'the last repayment confirmed: everybody hears that all is settled'(browser) {
    rows = [record('expense', '住宿', 'me', 'me', { mei: 500 }), record('settlement', '還款', 'mei', 'mei', { me: 500 }, 'pending')]
    const page = await open(browser, '/review')
    await page.getByRole('button', { name: '確認收款' }).click()
    await page.getByRole('button', { name: '確認收款' }).waitFor({ state: 'detached' })
    await told({ mei: '全部結清｜對方確認收到還款 NT$500，「東京」沒有未付或待確認的款項了', ming: '全部結清｜「東京」沒有未付或待確認的款項了' })
  },
}

// ---------- Run ----------

const vapid = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' })
const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(vapid.x, 'base64url'), Buffer.from(vapid.y, 'base64url')]).toString('base64url')
const env = {
  ...process.env, NEXT_PUBLIC_SUPABASE_URL: `http://localhost:${API_PORT}`, NEXT_PUBLIC_SUPABASE_ANON_KEY: 'stand-in', NEXT_PUBLIC_SITE_URL: APP,
  SUPABASE_SERVICE_ROLE_KEY: '', NEXT_PUBLIC_ADSENSE_CLIENT: '', NEXT_TELEMETRY_DISABLED: '1',
  NEXT_PUBLIC_VAPID_PUBLIC_KEY: publicKey,
}
const NEXT = 'node_modules/next/dist/bin/next'
const build = spawnSync(process.execPath, [NEXT, 'build'], { env, encoding: 'utf8' })
if (build.status !== 0) { console.error(build.stdout, build.stderr); process.exit(1) }
let failures = 0
try {
  api.listen(API_PORT, 'localhost'); pushService.listen(PUSH_PORT, 'localhost')
  await Promise.all([once(api, 'listening'), once(pushService, 'listening')])
  // Only for the running server, never part of the build.
  const secrets = { SUPABASE_SERVICE_ROLE_KEY: 'stand-in', VAPID_SUBJECT: 'mailto:test@example.com', VAPID_PRIVATE_KEY: vapid.d }
  const app = endWithMe(spawn(process.execPath, [NEXT, 'start', '-p', String(APP_PORT)], { env: { ...env, ...secrets }, stdio: ['ignore', 'pipe', process.env.DEBUG ? 'inherit' : 'ignore'] }))
  const exited = once(app, 'exit').then(() => { throw new Error('next start exited; is the port in use?') })
  const ready = (async () => { for await (const chunk of app.stdout) if (String(chunk).includes('Ready')) return })()
  await Promise.race([ready, exited])
  exited.catch(() => {})
  app.stdout.resume()
  const browser = await chromium.launch({ headless: true })
  for (const [name, test] of Object.entries(TESTS)) {
    received = []
    try {
      await test(browser)
      console.log(`PASS ${name}`)
    } catch (error) {
      failures++
      console.log(`FAIL ${name}\n     ${error.message.split('\n').slice(0, 3).join(' | ').slice(0, 500)}`)
    }
    for (const context of browser.contexts()) await context.close()
  }
} catch (error) {
  failures++
  console.error(error)
}
process.exit(failures ? 1 : 0)
