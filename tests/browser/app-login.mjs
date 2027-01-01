/**
 * SHARE-IOS-2A against the real build: the app's token decides who is asking,
 * whatever cookies come along. The bundler splits the code, so only a build shows
 * that the route and the actions share one caller (lib/supabase/app-caller.ts).
 *
 *   node tests/browser/app-login.mjs
 *
 * No browser and no network, with its own in-memory Supabase, on the same
 * stand-in build as settlement-refresh.mjs: SKIP_BUILD=1 reuses one.
 */
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import http from 'node:http'
import { ledgerRow, newHiding } from '../fake-ledger.mjs'
import { endWithMe } from './leave-nothing.mjs'

const APP_PORT = Number(process.env.APP_PORT ?? 3277)
const API_PORT = Number(process.env.API_PORT ?? 54477)
const SITE = `http://localhost:${APP_PORT}`
const APP = 'capacitor://localhost'
const TRIP = 'c0000000-0000-4000-8000-000000000001'

function check(condition, message) { if (!condition) throw new Error(message) }

// ---------- In-memory Supabase: 甲 and 乙, each alone in a ledger of their own ----------

const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
const exp = Math.floor(Date.now() / 1000) + 86_400
const tokenOf = sub => `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ sub, exp, aud: 'authenticated', role: 'authenticated', email: `${sub}@example.com` })}.c2ln`
const tokens = { a: tokenOf('user-a'), b: tokenOf('user-b') }
const known = new Map(Object.values(tokens).map(token => [`Bearer ${token}`, JSON.parse(Buffer.from(token.split('.')[1], 'base64url')).sub]))
/** Who the database took each expense from */
let writes = []

const api = http.createServer(async (req, res) => {
  req.resume()
  const { pathname, searchParams } = new URL(req.url, 'http://api')
  const who = known.get(req.headers.authorization)
  const reply = (body, status = 200, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body))
  // Answers in another order than they were asked
  await new Promise(resolve => setTimeout(resolve, Math.random() * 20))
  if (pathname === '/auth/v1/user') return who ? reply({ id: who, aud: 'authenticated', email: `${who}@example.com` }) : reply({ code: 403, error_code: 'bad_jwt', msg: 'x' }, 403)
  if (!pathname.startsWith('/rest/')) return reply({}, 404)
  if (pathname.endsWith('/rpc/create_expense_once')) { writes.push(who); return reply('created') }
  if (pathname.endsWith('/rpc/my_hidden')) return reply(newHiding().call('rpc/my_hidden'))
  if (!pathname.endsWith('/trips')) return reply([])
  const trip = { id: TRIP, name: who, type: 'other', created_by: who, created_at: '2026-01-01', start_date: null, end_date: null, foreign_currency: null, exchange_rate: null }
  const row = searchParams.has('id')
    ? ledgerRow(searchParams, { trip, members: [{ user_id: who, profiles: { id: who, display_name: who } }], expenses: [] })
    : { ...trip, mine: [{ user_id: who }], members: [{ count: 1 }] }
  return reply([row], 200, { 'content-range': '0-0/1' })
})

// ---------- Checks ----------

const cookieOf = token => `sb-localhost-auth-token=base64-${encode({ access_token: token, refresh_token: 'r', expires_in: 86_400, expires_at: exp, token_type: 'bearer', user: { id: 'x' } })}`
const asA = { cookie: cookieOf(tokens.a) }
const bearer = token => ({ authorization: `Bearer ${token}` })
const read = (path, headers) => fetch(SITE + path, { headers, redirect: 'manual' })
const result = async response => (await response.json()).result
function record(userId, headers) {
  const body = new FormData()
  body.set('$name', 'createExpense')
  body.set('$args', JSON.stringify([{ requestId: 'r', userId, tripId: TRIP, title: '拉麵', amount: 10, currency: 'TWD', paidBy: userId, paidAt: '2026-01-01T00:00:00Z', splits: [{ user_id: userId, amount: 10 }] }]))
  return fetch(`${SITE}/api/write`, { method: 'POST', body, headers: { 'x-write': '1', ...headers } })
}

const TESTS = {
  async 'cookie of 甲, token of 乙: everything is 乙'() {
    check((await result(await record('user-b', { ...asA, ...bearer(tokens.b) }))).success, 'the write is accepted')
    check(writes.join() === 'user-b', `written as ${writes}`)
    check((await result(await record('user-a', { ...asA, ...bearer(tokens.b) }))).error.includes('帳號換了'), 'a form of 甲 is refused')
    check((await result(await read('/api/app/trips', { ...asA, ...bearer(tokens.b) }))).me === 'user-b', 'the list')
    const ledger = await result(await read(`/api/app/trips/${TRIP}`, { ...asA, ...bearer(tokens.b) }))
    check(ledger.me === 'user-b' && ledger.trip.name === 'user-b' && ledger.settlement.view.status === 'empty', 'the ledger')
  },
  async 'many at once: nobody becomes somebody else'() {
    await Promise.all(Array.from({ length: 60 }, async (_, i) => {
      const name = i % 2 ? 'a' : 'b', headers = { ...asA, ...bearer(tokens[name]) }
      const seen = i % 3 ? (await result(await read('/api/app/trips', headers))).trips[0].name : (await result(await record(`user-${name}`, headers))).success && `user-${name}`
      check(seen === `user-${name}`, `request ${i} of ${name} saw ${seen}`)
    }))
  },
  async 'cookie of 甲, bad token: refused, nothing written'() {
    // Workers drop an empty header, so there only the origin tells that it is the app.
    for (const headers of [{ authorization: 'Bearer x' }, bearer(tokenOf('nobody')), { authorization: 'Basic x' }, { authorization: '', origin: APP }, { origin: APP }]) {
      const reply = await result(await record('user-a', { ...asA, ...headers }))
      check(reply.access === 'login' && !reply.success, `${JSON.stringify(headers).slice(0, 40)} got ${JSON.stringify(reply)}`)
      check((await read('/api/app/trips', { ...asA, ...headers })).status === 401, 'reading')
    }
    check(writes.length === 0, 'something was written')
  },
  async 'the website: cookie only, as before'() {
    check((await result(await record('user-a', { ...asA, 'sec-fetch-site': 'same-origin' }))).success, 'the write is accepted')
    check(writes.join() === 'user-a', `written as ${writes}`)
    check((await record('user-a', { ...asA, 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' })).status === 403, 'another site is refused')
    check((await read('/api/app/trips', asA)).status === 401, 'the addresses of the app take no cookie')
  },
  async 'only the app may ask from another origin'() {
    for (const path of ['/api/write', '/api/app/trips', `/api/app/trips/${TRIP}`, `/avatars/${TRIP}/${TRIP}`]) {
      const ask = async origin => (await fetch(SITE + path, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'GET' } })).headers
      const app = await ask(APP)
      check(app.get('access-control-allow-origin') === APP && !app.has('access-control-allow-credentials'), `${path} for the app`)
      for (const origin of ['null', 'Capacitor://localhost', 'https://evil.example']) check(!(await ask(origin)).has('access-control-allow-origin'), `${path} for ${origin}`)
    }
    const reply = await read('/api/app/trips', { ...bearer(tokens.b), origin: APP })
    check(reply.headers.get('access-control-allow-origin') === APP && reply.headers.get('cache-control') === 'no-store', 'the answer itself')
  },
}

// ---------- Run ----------

const NEXT = 'node_modules/next/dist/bin/next'
const env = { ...process.env, NEXT_PUBLIC_SUPABASE_URL: `http://localhost:${API_PORT}`, NEXT_PUBLIC_SUPABASE_ANON_KEY: 'stand-in', NEXT_PUBLIC_SITE_URL: SITE, SUPABASE_SERVICE_ROLE_KEY: '', NEXT_PUBLIC_ADSENSE_CLIENT: '', NEXT_TELEMETRY_DISABLED: '1' }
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
  for (const [name, test] of Object.entries(TESTS)) {
    writes = []
    try { await test(); console.log(`PASS ${name}`) } catch (error) { failures++; console.log(`FAIL ${name}\n     ${error.message}`) }
  }
} catch (error) {
  failures++
  console.error(error)
}
process.exit(failures ? 1 : 0)
