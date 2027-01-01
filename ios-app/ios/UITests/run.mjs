/**
 * run.mjs <udid> <derived data> [<existing folder for pictures>]
 * The UI tests on a simulator that is booted and has the trial app; the README says how to get there.
 * LOOK=dark for the other look, ONLY=<name of a test> for one.
 */
import { execFileSync, spawn } from 'node:child_process'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PEOPLE, SITE_PORT, sql, start, stop } from '../../trial/server.mjs'

const [udid, derived, shots] = process.argv.slice(2)
if (!derived) { console.error('run.mjs <udid> <derived data> [<folder for pictures>]'); process.exit(2) }
const { LOOK = 'light', ONLY } = process.env
const BEHIND = 3376, CONTROL = 3390
const here = path.dirname(fileURLToPath(import.meta.url))

/** The next expense is saved and its answer never arrives */
let lose = false
/** Asking whether something was recorded does not get through */
let noCheck = false
/** The website cannot be reached at all */
let off = false

/** Between the app and the website */
const between = http.createServer(async (request, response) => {
  if (off) { request.socket.destroy(); return }
  const parts = []
  for await (const part of request) parts.push(part)
  const body = Buffer.concat(parts), write = request.method === 'POST' && request.url === '/api/write' ? body.toString('latin1') : ''
  if (noCheck && write.includes('wasRecorded')) { request.socket.destroy(); return }
  const lost = lose && write.includes('createExpense')
  if (lost) lose = false
  const up = http.request({ host: '127.0.0.1', port: BEHIND, method: request.method, path: request.url, headers: request.headers }, answer => {
    if (lost) { answer.resume(); return }
    response.writeHead(answer.statusCode, answer.headers)
    answer.pipe(response)
  })
  up.on('error', () => request.socket.destroy())
  up.end(body)
})
/** `ctl` in UITests.swift */
const control = http.createServer(async (request, response) => {
  const what = decodeURIComponent(request.url.slice(1))
  try {
    let said = 'ok'
    if (what.startsWith('rows/')) said = await sql(`SELECT count(*) FROM expenses WHERE title = :'title';`, { title: what.slice(5) })
    else if (what === 'lose') lose = true
    else if (what === 'nocheck') noCheck = true
    else if (what === 'check') noCheck = false
    else if (what === 'off' || what === 'on') off = what === 'off'
    else if (what.startsWith('add/')) {
      await sql(`SELECT set_config('request.jwt.claims', json_build_object('sub', :'me')::text, false);
        SELECT create_expense_once(gen_random_uuid(), (SELECT id FROM trips WHERE name = '室友日常'), :'title', 100, 'TWD', :'me', now(), json_build_array(json_build_object('user_id', :'me', 'amount', 100))::jsonb, NULL);`, { me: PEOPLE.hua.id, title: what.slice(4) })
    }
    else if (what === 'expire') await sql('DELETE FROM auth.sessions;')
    else said = 'unknown'
    response.end(said)
  } catch (error) { response.writeHead(500).end(error.message) }
})

let code = 1
try {
  const { password } = await start({ host: 'localhost', port: BEHIND, fresh: true })
  between.listen(SITE_PORT)
  control.listen(CONTROL, '127.0.0.1')
  // The first answer of each takes a while otherwise
  await Promise.all(['api/app/trips', 'api/app/settings'].map(page => fetch(`http://127.0.0.1:${BEHIND}/${page}`).catch(() => {})))
  execFileSync('xcrun', ['simctl', 'ui', udid, 'appearance', LOOK])
  const tests = spawn('xcodebuild', ['test-without-building', '-project', path.join(here, 'UITests.xcodeproj'), '-scheme', 'UITests', '-derivedDataPath', derived, '-destination', `id=${udid}`, '-parallel-testing-enabled', 'NO', '-collect-test-diagnostics', 'never', ...(ONLY ? [`-only-testing:UITests/UITests/${ONLY}`] : [])],
    { env: { ...process.env, TEST_RUNNER_PASSWORD: password, TEST_RUNNER_LOOK: LOOK, ...(process.env.STORE && { TEST_RUNNER_STORE: '1' }), ...(shots && { TEST_RUNNER_SHOTS: path.resolve(shots) }) } })
  for (const stream of [tests.stdout, tests.stderr]) stream.on('data', part => part.toString().split('\n').filter(line => /error:|Test Case|Executed|TEST /.test(line)).forEach(line => console.log(line)))
  code = await new Promise(done => { tests.on('close', done); tests.on('error', () => done(1)) })
} catch (error) { console.error(error.message) }
stop()
process.exit(code ?? 1)
