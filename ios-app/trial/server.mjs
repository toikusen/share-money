/**
 * Everything the trial app talks to, on this Mac: a Postgres of its own with all
 * migrations, PostgREST, a small stand-in for Supabase Auth (sign in, link, renew,
 * sign out, delete an account) and the website. Made-up people and ledgers; nothing here reaches the real ones.
 *
 *   npm run trial             # in ios-app; Ctrl-C stops all of it
 *   npm run trial -- --fresh  # the same with new data
 *
 * Needs Postgres 17 on PATH. Keeps its data and PostgREST in ios-app/.trial.
 */
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { hostname } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '../..')
export const HOME = path.resolve(HERE, '../.trial')
export const SITE_PORT = 3377
export const AUTH_PORT = 54377
const DB_PORT = 54378
const REST_PORT = 54379
const REST = { file: 'postgrest-v14.18-macos-aarch64.tar.xz', sha256: 'e38374c68b927c565b62eebfd32f7b3ce4fe8801cac41c21565a1ce7dbac85b6' }
export const PEOPLE = {
  hua: { id: 'a0000000-0000-4000-8000-000000000001', email: 'hua@trial.test', name: '林小華' },
  mei: { id: 'a0000000-0000-4000-8000-000000000002', email: 'mei@trial.test', name: '張小美' },
}

const ends = []
/** What was started last ends first, also after an error or Ctrl-C. */
export function stop() { while (ends.length) try { ends.pop()() } catch (error) { console.error(error.message) } }
const child = (file, args, options) => {
  const started = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options })
  ends.push(() => started.kill('SIGTERM'))
  return started
}

// ---------- Postgres ----------

const env = { ...process.env, PGHOST: '127.0.0.1', PGPORT: String(DB_PORT), PGUSER: 'postgres', PGDATABASE: 'postgres' }
/** `values` are quoted by psql: :'name' in the statement */
export async function sql(statement, values = {}) {
  const vars = Object.entries(values).flatMap(([name, value]) => ['-v', `${name}=${value}`])
  const psql = run('psql', ['-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', ...vars, '-f', '-'], { env, maxBuffer: 1e8 })
  psql.child.stdin.end(statement)
  return (await psql).stdout.trim()
}
const as = (who, statement) => `SELECT set_config('request.jwt.claims', '{"sub":"${who.id}"}', false);\n${statement}\n`

/** With what somebody signs in, next to the password everybody has here */
const IDENTITIES = `SET client_min_messages = warning; CREATE TABLE IF NOT EXISTS trial.identities (provider text, sub text, user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE, PRIMARY KEY (provider, sub)); ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS raw_app_meta_data jsonb;`

async function database() {
  const dir = path.join(HOME, 'db'), fresh = !existsSync(dir)
  if (fresh) execFileSync('initdb', ['-D', dir, '-U', 'postgres', '--auth=trust', '-E', 'UTF8'], { stdio: 'ignore' })
  execFileSync('pg_ctl', ['-D', dir, '-o', `-p ${DB_PORT} -k /tmp -c listen_addresses=127.0.0.1`, '-l', path.join(HOME, 'db.log'), '-w', 'start'], { stdio: 'ignore' })
  ends.push(() => execFileSync('pg_ctl', ['-D', dir, '-m', 'fast', '-w', 'stop'], { stdio: 'ignore' }))
  if (!fresh) return sql(IDENTITIES)
  // The same small slice of Supabase the database tests use
  const slice = /<<'SQL'\n([\s\S]*?)\nSQL\n/.exec(readFileSync(path.join(ROOT, 'supabase/tests/run_local.sh'), 'utf8'))[1]
  await sql(slice)
  const migrations = path.join(ROOT, 'supabase/migrations')
  for (const file of readdirSync(migrations).filter(f => f.endsWith('.sql')).sort()) {
    await run('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', path.join(migrations, file)], { env }).catch(error => { throw new Error(`${file}: ${error.stderr}`) })
  }
  await sql(`CREATE SCHEMA trial; CREATE TABLE trial.renewals (token text PRIMARY KEY, session_id uuid NOT NULL REFERENCES auth.sessions(id) ON DELETE CASCADE);`)
  await sql(IDENTITIES)
  await seed()
}

const split = parts => JSON.stringify(Object.entries(parts).map(([user_id, amount]) => ({ user_id, amount })))
const expense = (who, trip, title, amount, currency, day, parts) =>
  as(who, `SELECT create_expense_once(gen_random_uuid(), (SELECT id FROM trips WHERE name = '${trip}'), '${title}', ${amount}, '${currency}', '${who.id}', now() - interval '${day} days', '${split(parts)}', NULL);`)
const repay = (from, to, trip, amount) => `${as(from, `SELECT record_settlement(gen_random_uuid(), (SELECT id FROM trips WHERE name = '${trip}'), '${to.id}', ${amount}, 'TWD', now());`)}`

/** Foreign currency, amounts that do not divide, and repayments: confirmed, waiting, and everything settled. */
async function seed() {
  const { hua, mei } = PEOPLE
  for (const p of [hua, mei]) await sql(`INSERT INTO auth.users VALUES (:'id', :'email', jsonb_build_object('name', :'name'));`, p)
  const trip = (name, rate, start, end, currency, type) => as(hua, `SELECT create_trip_once(gen_random_uuid(), '${name}', ${rate}, ${start}, ${end}, ${currency}, '${type}');`)
    + as(mei, `SELECT join_trip((SELECT invite_token FROM trips WHERE name = '${name}'));`)
  await sql(trip('京都五天', 0.2137, "current_date - 4", 'current_date', "'JPY'", 'travel')
    + as(hua, `SELECT add_offline_member((SELECT id FROM trips WHERE name = '京都五天'), '爸爸');`)
    + trip('室友日常', 'NULL', 'NULL', 'NULL', 'NULL', 'household')
    + trip('週五聚餐', 'NULL', 'NULL', 'NULL', 'NULL', 'dining'))
  const dad = await sql(`SELECT id FROM profiles WHERE offline_trip_id IS NOT NULL;`)
  await sql(
    expense(mei, '京都五天', '清水寺旁的旅館', 45800, 'JPY', 3, { [hua.id]: 15267, [mei.id]: 15267, [dad]: 15266 })
    + expense(hua, '京都五天', '拉麵午餐', 3700, 'JPY', 2, { [hua.id]: 1234, [mei.id]: 1233, [dad]: 1233 })
    + expense(hua, '京都五天', '機場接送', 1000, 'TWD', 1, { [hua.id]: 333.34, [mei.id]: 333.33, [dad]: 333.33 })
    + repay(hua, mei, '京都五天', 500)
    + as(mei, `SELECT answer_settlement((SELECT id FROM expenses WHERE kind = 'settlement' AND amount = 500), true);`)
    + expense(hua, '室友日常', '電費', 1001, 'TWD', 6, { [hua.id]: 500.5, [mei.id]: 500.5 })
    + repay(mei, hua, '室友日常', 200)
    + expense(mei, '週五聚餐', '燒肉', 2400, 'TWD', 5, { [hua.id]: 1200, [mei.id]: 1200 })
    + repay(hua, mei, '週五聚餐', 1200)
    + as(mei, `SELECT answer_settlement((SELECT id FROM expenses WHERE kind = 'settlement' AND amount = 1200), true);`))
}

// ---------- Auth ----------

const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
const sign = (text, secret) => createHmac('sha256', secret).update(text).digest('base64url')
export function tokenFor(user, session, secret, seconds) {
  const now = Math.floor(Date.now() / 1000)
  const text = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ sub: user, session_id: session, role: 'authenticated', aud: 'authenticated', iat: now, exp: now + seconds })}`
  return `${text}.${sign(text, secret)}`
}
function claimsOf(header, secret) {
  const [head, body, mark] = /^Bearer (.+)$/.exec(header ?? '')?.[1].split('.') ?? []
  const good = Buffer.from(sign(`${head}.${body}`, secret)), given = Buffer.from(mark ?? '')
  if (good.length !== given.length || !timingSafeEqual(good, given)) return null
  const claims = JSON.parse(Buffer.from(body, 'base64url'))
  return claims.exp > Date.now() / 1000 ? claims : null
}

/** What the website deletes accounts with */
const serviceKey = secret => {
  const text = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ role: 'service_role', exp: Math.floor(Date.now() / 1000) + 30 * 86_400 })}`
  return `${text}.${sign(text, secret)}`
}

export async function openSession(user, { secret, seconds }) {
  const session = randomUUID()
  await sql(`INSERT INTO auth.sessions VALUES (:'session', :'user', now());`, { session, user })
  return loginOf(user, session, { secret, seconds })
}
async function loginOf(user, session, { secret, seconds }) {
  const renewal = randomBytes(24).toString('base64url')
  await sql(`INSERT INTO trial.renewals VALUES (:'renewal', :'session');`, { renewal, session })
  return { access_token: tokenFor(user, session, secret, seconds), refresh_token: renewal, expires_in: seconds, expires_at: Math.floor(Date.now() / 1000) + seconds, token_type: 'bearer', user: { id: user } }
}

/** Stands in for what Apple and Google sign; the tests make them (test/browser.mjs). */
export const idToken = claims => `trial.${encode(claims)}.x`
function idTokenOf(token) { try { return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url')) ?? {} } catch { return {} } }

const ALLOW = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, apikey, content-type', 'access-control-allow-methods': 'GET, POST' }

function gateway({ secret, password, settings }) {
  const refused = (res, status, error_code) => res.writeHead(status, { ...ALLOW, 'content-type': 'application/json' }).end(JSON.stringify({ code: status, error_code, msg: error_code }))
  const answer = (res, body) => res.writeHead(200, { ...ALLOW, 'content-type': 'application/json' }).end(JSON.stringify(body))
  async function auth(req, res, url) {
    const claims = claimsOf(req.headers.authorization, secret)
    const exists = claims?.session_id && await sql(`SELECT 1 FROM auth.sessions WHERE id = :'id';`, { id: claims.session_id })
    if (url.pathname === '/auth/v1/user') return exists ? answer(res, { id: claims.sub, aud: 'authenticated', role: 'authenticated', email: await sql(`SELECT email FROM auth.users WHERE id = :'id';`, { id: claims.sub }), identities: JSON.parse(await sql(`SELECT coalesce(json_agg(json_build_object('provider', provider, 'id', sub)), '[]') FROM trial.identities WHERE user_id = :'id';`, { id: claims.sub })) }) : refused(res, 403, 'session_not_found')
    if (url.pathname === '/auth/v1/logout') {
      if (!exists) return refused(res, 403, 'session_not_found')
      await sql(`DELETE FROM auth.sessions WHERE id = :'id';`, { id: claims.session_id })
      return res.writeHead(204, ALLOW).end()
    }
    const [, leaving] = /^\/auth\/v1\/admin\/users\/([0-9a-f-]{36})$/.exec(url.pathname) ?? []
    if (leaving && req.method === 'DELETE') {
      if (claims?.role !== 'service_role') return refused(res, 403, 'not_admin')
      return await sql(`DELETE FROM auth.users WHERE id = :'leaving' RETURNING 1;`, { leaving }) ? answer(res, {}) : refused(res, 404, 'user_not_found')
    }
    let text = ''
    for await (const part of req) text += part
    const body = JSON.parse(text || '{}')
    // For scripts/review-accounts.mjs: looking, making one, another password. Here everybody has the same.
    const managed = /^\/auth\/v1\/admin\/users(?:\/([0-9a-f-]{36}))?$/.exec(url.pathname)
    if (managed && ['GET', 'POST', 'PUT'].includes(req.method)) {
      if (claims?.role !== 'service_role') return refused(res, 403, 'not_admin')
      if (req.method === 'GET') return answer(res, { users: Number(url.searchParams.get('page')) > 1 ? [] : JSON.parse(await sql(`SELECT coalesce(json_agg(json_build_object('id', id, 'email', email, 'app_metadata', raw_app_meta_data)), '[]') FROM auth.users;`)) })
      if (body.password !== password) return refused(res, 422, 'weak_password')
      if (managed[1]) return answer(res, { id: managed[1] })
      const id = randomUUID()
      await sql(`INSERT INTO auth.users (id, email, raw_user_meta_data, raw_app_meta_data) VALUES (:'id', :'email', :'user', :'app');`, { id, email: body.email, user: JSON.stringify(body.user_metadata ?? {}), app: JSON.stringify(body.app_metadata ?? {}) })
      return answer(res, { id })
    }
    if (url.pathname !== '/auth/v1/token') return refused(res, 404, 'not_found')
    if (url.searchParams.get('grant_type') === 'password') {
      const person = await sql(`SELECT id FROM auth.users WHERE email = :'email';`, { email: String(body.email) })
      return person && body.password === password ? answer(res, await openSession(person, { secret, seconds: settings.seconds })) : refused(res, 400, 'invalid_credentials')
    }
    if (url.searchParams.get('grant_type') === 'id_token') {
      const { sub, email, name, nonce } = idTokenOf(body.id_token), { provider } = body
      if (!sub || nonce !== createHash('sha256').update(String(body.nonce)).digest('hex')) return refused(res, 400, 'bad_id_token')
      const whose = await sql(`SELECT user_id FROM trial.identities WHERE provider = :'provider' AND sub = :'sub';`, { provider, sub })
      if (body.link_identity && !exists) return refused(res, 403, 'session_not_found')
      if (body.link_identity && whose) return refused(res, 422, 'identity_already_exists')
      // As Supabase does: the same address, which both have checked, is the same person
      let person = body.link_identity ? claims.sub : whose || await sql(`SELECT id FROM auth.users WHERE email = :'email';`, { email })
      if (!person) await sql(`INSERT INTO auth.users VALUES (:'person', :'email', jsonb_strip_nulls(jsonb_build_object('name', nullif(:'name', ''))));`, { person: person = randomUUID(), email, name: name ?? '' })
      if (!whose) await sql(`INSERT INTO trial.identities VALUES (:'provider', :'sub', :'person');`, { provider, sub, person })
      return answer(res, await openSession(person, { secret, seconds: settings.seconds }))
    }
    if (url.searchParams.get('grant_type') !== 'refresh_token') return refused(res, 400, 'validation_failed')
    const found = await sql(`DELETE FROM trial.renewals r USING auth.sessions s WHERE r.token = :'token' AND s.id = r.session_id RETURNING s.user_id || ' ' || s.id;`, { token: String(body.refresh_token) })
    if (!found) return refused(res, 400, 'refresh_token_not_found')
    return answer(res, await loginOf(...found.split(' '), { secret, seconds: settings.seconds }))
  }
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://auth')
    if (req.method === 'OPTIONS') return res.writeHead(204, ALLOW).end()
    if (url.pathname.startsWith('/auth/v1/')) return void auth(req, res, url).catch(error => { console.error(error.message); refused(res, 500, 'unexpected_failure') })
    if (!url.pathname.startsWith('/rest/v1/')) return refused(res, 404, 'not_found')
    const up = http.request({ host: '127.0.0.1', port: REST_PORT, method: req.method, path: req.url.slice('/rest/v1'.length), headers: { ...req.headers, host: 'rest' } }, back => { res.writeHead(back.statusCode, back.headers); back.pipe(res) })
    up.on('error', () => refused(res, 503, 'no_database'))
    req.pipe(up)
  })
}

// ---------- PostgREST and the website ----------

async function postgrest(secret) {
  const file = path.join(HOME, 'postgrest')
  if (!existsSync(file)) {
    console.log('fetching PostgREST')
    const response = await fetch(`https://github.com/PostgREST/postgrest/releases/download/v14.18/${REST.file}`)
    const packed = Buffer.from(await response.arrayBuffer())
    if (createHash('sha256').update(packed).digest('hex') !== REST.sha256) throw new Error('PostgREST is not the file it should be')
    writeFileSync(path.join(HOME, REST.file), packed)
    execFileSync('tar', ['xJf', path.join(HOME, REST.file), '-C', HOME, 'postgrest'])
    rmSync(path.join(HOME, REST.file))
  }
  const started = child(file, [], { env: { DYLD_FALLBACK_LIBRARY_PATH: execFileSync('pg_config', ['--libdir'], { encoding: 'utf8' }).trim(), PGRST_DB_URI: `postgres://postgres@127.0.0.1:${DB_PORT}/postgres`, PGRST_DB_SCHEMAS: 'public', PGRST_DB_ANON_ROLE: 'anon', PGRST_JWT_SECRET: secret, PGRST_SERVER_PORT: String(REST_PORT), PGRST_SERVER_HOST: '127.0.0.1', PGRST_DB_MAX_ROWS: '1000' }, stdio: ['ignore', 'ignore', 'pipe'] })
  let said = ''
  started.stderr.on('data', part => { said = (said + part).slice(-2000) })
  await answers(`http://127.0.0.1:${REST_PORT}/`, started, () => said)
}

async function answers(address, from, why) {
  for (let i = 0; i < 240 && from.exitCode === null && from.signalCode === null; i++) {
    if (await fetch(address, { redirect: 'manual' }).then(r => r.status < 500, () => false)) return
    await new Promise(done => setTimeout(done, 250))
  }
  throw new Error(`${address} does not answer\n${why()}`)
}

/** `host`: the name the website is given for itself and for Auth. `port`: another one than the app asks, for something in between. */
export async function start({ host, port = SITE_PORT, fresh = false, seconds = 3600 }) {
  if (fresh) for (const name of ['db', 'secrets.json']) rmSync(path.join(HOME, name), { recursive: true, force: true })
  mkdirSync(HOME, { recursive: true })
  const kept = path.join(HOME, 'secrets.json')
  if (!existsSync(kept)) writeFileSync(kept, JSON.stringify({ secret: randomBytes(32).toString('hex'), password: randomBytes(4).toString('hex') }), { mode: 0o600 })
  const { secret, password } = JSON.parse(readFileSync(kept, 'utf8'))
  writeFileSync(path.join(HOME, 'service-key'), serviceKey(secret), { mode: 0o600 })
  const settings = { seconds }
  await database()
  await postgrest(secret)
  const auth = gateway({ secret, password, settings })
  auth.listen(AUTH_PORT)
  await once(auth, 'listening')
  ends.push(() => { auth.close(); auth.closeAllConnections() })
  const site = `http://${host}:${SITE_PORT}`
  const next = child(process.execPath, ['node_modules/next/dist/bin/next', 'dev', '-p', String(port)], { cwd: ROOT, env: { ...process.env, NEXT_PUBLIC_SUPABASE_URL: `http://${host}:${AUTH_PORT}`, NEXT_PUBLIC_SUPABASE_ANON_KEY: 'trial', NEXT_PUBLIC_SITE_URL: site, SUPABASE_SERVICE_ROLE_KEY: serviceKey(secret), NEXT_PUBLIC_ADSENSE_CLIENT: '', NEXT_TELEMETRY_DISABLED: '1' } })
  let said = ''
  for (const stream of [next.stdout, next.stderr]) stream.on('data', part => { said = (said + part).slice(-4000) })
  await answers(`http://127.0.0.1:${port}/version`, next, () => said)
  return { site, secret, password, settings, said: () => said }
}

process.once('exit', stop)
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => process.exit(1))

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const host = process.env.TRIAL_HOST ?? `${hostname().replace(/\.local$/, '')}.local`
  const { site, password } = await start({ host, fresh: process.argv.includes('--fresh') })
  console.log(`\nReady: ${site}\nSign in with ${Object.values(PEOPLE).map(p => p.email).join(' or ')}, password ${password}\nLeave this window open; Ctrl-C stops everything.`)
}
