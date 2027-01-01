/**
 * The trial app in WebKit, against the real thing on this Mac (trial/server.mjs):
 * Postgres with all migrations and the website. Only the Swift half is a stand-in.
 * Requests pass through here, so that answers can be late or lost.
 *
 *   npm run test:browser          # in ios-app
 *   ONLY=<pattern> SHOTS=<existing folder> node test/browser.mjs
 *
 * Headless. Starts with new data every time; do not run it next to `npm run trial`.
 */
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { webkit } from 'playwright-core'
import { AUTH_PORT, PEOPLE, SITE_PORT, idToken, openSession, sql, start, stop } from '../trial/server.mjs'

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PAGE = 'http://localhost:3399'
const { ONLY, SHOTS } = process.env
const UNSURE = /不確定有沒有記到/
/** Text at twice its size */
const TEXT_200 = 'html{font-size:200%} .text-xs{font-size:24px!important} .text-\\[15px\\]{font-size:30px!important}'
const check = (condition, message) => { if (!condition) throw new Error(message) }
const rows = title => sql(`SELECT count(*) FROM expenses WHERE title = :'title';`, { title }).then(Number)
async function until(what, test, ms = 8_000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(done => setTimeout(done, 100))) if (await test()) return
  throw new Error(`never: ${what}`)
}

// The second has what the trial leaves out: the notices, and the sign-in of the released app.
if (!process.env.SKIP_BUILD) for (const TRIAL_WHOLE of ['', '1']) execFileSync('npx', ['vite', 'build', '--mode', 'trial', '--logLevel', 'error'], { cwd: APP, env: { ...process.env, TRIAL_HOST: 'localhost', TRIAL_WHOLE }, stdio: 'inherit' })

// ---------- The Swift half ----------

/** Runs in the page: what Capacitor's bridge gives it, answered by `phone` below. */
function bridge() {
  const methods = ['setBar', 'read', 'write', 'erase', 'phone', 'noticePermission', 'askForNotices', 'openSettings', 'registerForNotices', 'unregisterForNotices', 'signInWithGoogle', 'signInWithApple', 'appleState', 'share', 'keptNames', 'readKept', 'writeKept', 'eraseKept', 'pullDone', 'vibrate']
  const then = {}
  window.webkit = { messageHandlers: { bridge: { postMessage() {} } } }
  window.fromSwift = (event, value) => then[event]?.(value)
  window.Capacitor = {
    PluginHeaders: [{ name: 'Shell', methods: [...methods.map(name => ({ name, rtype: 'promise' })), { name: 'addListener', rtype: 'callback' }, { name: 'removeListener' }] }],
    nativePromise: (_, method, options) => window.toSwift(method, options ?? {}).then(answer => { if (answer.failed) throw Object.assign(new Error('native'), { code: answer.failed }); return answer }),
    nativeCallback: (_, method, options, callback) => { if (method === 'addListener') { then[options.eventName] = callback; void window.toSwift('listening', options).then(kept => { if (kept.url) callback(kept) }) } return Promise.resolve('1') },
  }
}

/** One iPhone. Its Keychain, files and storage outlive the app, as they do there. */
async function iphone(browser, { scheme = 'light', app = 'trial' } = {}) {
  const context = await browser.newContext({ viewport: { width: 390, height: 746 }, deviceScaleFactor: 2, colorScheme: scheme, locale: 'zh-TW', timezoneId: 'Asia/Taipei', hasTouch: true, isMobile: true })
  const phone = { keychain: new Map(), files: new Map(), filesLocked: false, bar: {}, permission: 'prompt', registered: false, tapped: null, linked: null, locked: false, shared: [], mayShare: true, mayVibrate: true, calls: [], onSite: null, errors: [], providers: false, apple: null, google: null, appleSays: 'authorized' }
  // Its own: the server gives a phone to the login that came last.
  const token = randomBytes(32).toString('hex')
  const swift = {
    setBar: bar => { phone.bar = bar },
    pullDone: () => { phone.turning = false },
    vibrate: () => { if (!phone.mayVibrate) throw new Error('no') },
    read: ({ key }) => { if (phone.locked) throw new Error('Keychain -25308'); return phone.keychain.has(key) ? { value: phone.keychain.get(key) } : {} },
    write: ({ key, value }) => { phone.keychain.set(key, value) },
    erase: ({ key }) => { phone.keychain.delete(key) },
    keptNames: () => ({ names: [...phone.files.keys()] }),
    readKept: ({ name }) => { if (phone.locked || phone.filesLocked) throw new Error('NSCocoaErrorDomain 257'); return phone.files.has(name) ? { value: phone.files.get(name) } : {} },
    writeKept: ({ name, value }) => { if (phone.locked || phone.filesLocked) throw new Error('NSCocoaErrorDomain 513'); phone.files.set(name, value) },
    eraseKept: ({ name }) => { if (name) phone.files.delete(name); else phone.files.clear() },
    phone: () => ({ version: '0.1.0 (1)', environment: 'sandbox', google: phone.providers, apple: phone.providers }),
    signInWithApple: ({ nonce }) => { if (!phone.apple) throw Object.assign(new Error('closed'), { code: 'CANCELLED' }); return { idToken: idToken({ ...phone.apple, nonce }), code: 'c1', name: phone.apple.toApp ?? '', user: phone.apple.sub } },
    signInWithGoogle: ({ nonce }) => ({ idToken: idToken({ ...phone.google, nonce }) }),
    appleState: () => ({ state: phone.appleSays }),
    noticePermission: () => ({ state: phone.permission }),
    askForNotices: () => ({ state: (phone.permission = 'granted') }),
    openSettings: () => {},
    registerForNotices: () => { phone.registered = true; return { token } },
    unregisterForNotices: () => { phone.registered = false },
    share: ({ url }) => { if (!phone.mayShare) throw new Error('cannot open'); phone.shared.push(url) },
    // A tap that started the app is kept until the page listens, and handed over right then. `tapped`: a notice, `linked`: a link.
    listening: ({ eventName }) => { const what = { notice: 'tapped', link: 'linked' }[eventName]; if (!what) return; const kept = phone[what]; phone[what] = null; return kept },
  }
  await context.exposeFunction('toSwift', (method, options) => { phone.calls.push(method); try { return swift[method](options) ?? {} } catch (error) { if (error.code) return { failed: error.code }; throw error } })
  await context.addInitScript(bridge)
  await context.route(`${PAGE}/**`, route => {
    const file = new URL(route.request().url()).pathname
    return route.fulfill({ path: path.join(APP, 'dist', app, file === '/' ? 'index.html' : file) })
  })
  // The page is not at capacitor://localhost here, so say that it is.
  const cors = { 'access-control-allow-origin': PAGE, 'access-control-allow-headers': 'authorization, x-write, apikey, content-type' }
  await context.route(url => [SITE_PORT, AUTH_PORT].includes(Number(url.port)), async route => {
    const request = route.request(), url = new URL(request.url())
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    const send = async () => { const response = await route.fetch({ headers: { ...request.headers(), origin: 'capacitor://localhost' } }); return { response, headers: { ...response.headers(), ...cors } } }
    try {
      if (await phone.onSite?.({ route, request, url, send, cors })) return
      await route.fulfill(await send())
    } catch { /* the page is gone, or gave up */ }
  })
  phone.context = context
  phone.open = async () => {
    const page = phone.page = await context.newPage()
    page.on('pageerror', error => phone.errors.push(error.message))
    await page.goto(PAGE)
    return page
  }
  /** iOS ends the app */
  phone.kill = () => phone.page.close()
  phone.shot = async name => { if (SHOTS) await phone.page.screenshot({ path: path.join(SHOTS, `${name}-${scheme}.png`) }) }
  phone.swift = (event, value) => phone.page.evaluate(([e, v]) => window.fromSwift(e, v), [event, value])
  phone.session = () => JSON.parse(phone.keychain.get('login')).id
  /** The server said that this phone belongs to the login that is here now */
  phone.belongs = () => until('the phone is known to be theirs', async () => phone.keychain.has('login') && await phone.page.evaluate(() => localStorage.getItem('phone-of')) === phone.session())
  await phone.open()
  return phone
}
async function signIn(phone, who = PEOPLE.hua) {
  await phone.page.getByLabel('信箱').fill(who.email)
  await phone.page.getByLabel('密碼').fill(server.password)
  await phone.page.getByRole('button', { name: '登入', exact: true }).click()
}
async function openSettings(phone) {
  await phone.page.getByRole('link', { name: '設定', exact: true }).click()
  await until('the settings', () => phone.bar.title === '設定')
}
async function signOut(phone) {
  await openSettings(phone)
  await phone.page.getByRole('button', { name: '登出' }).click()
}
async function openLedger(phone, name) {
  await phone.page.getByRole('link', { name }).click()
  await phone.page.getByRole('heading', { name: '費用明細' }).waitFor()
}
async function fill(phone, title, amount = '100') {
  await phone.page.getByRole('button', { name: '記一筆' }).click()
  await phone.page.getByLabel('費用名稱').fill(title)
  await phone.page.getByLabel('金額', { exact: true }).fill(amount)
}
const send = phone => phone.page.getByRole('button', { name: '新增費用' }).click()
const listed = (phone, title) => phone.page.getByRole('button', { name: new RegExp(title) }).first().waitFor({ timeout: 8_000 })
const isWrite = (request, name) => request.method() === 'POST' && (request.postData() ?? '').includes(name)

/** A ledger of 張小美 with somebody offline in it, whom 林小華 may turn out to be. Answers with its links. */
async function invitedTo(name, member) {
  const as = `SELECT set_config('request.jwt.claims', '{"sub":"${PEOPLE.mei.id}"}', false);`
  await sql(`${as} SELECT create_trip_once(gen_random_uuid(), :'name', NULL, NULL, NULL, NULL, 'dining'); SELECT add_offline_member((SELECT id FROM trips WHERE name = :'name'), :'member');
    SELECT create_member_claim((SELECT p.id FROM profiles p JOIN trips t ON t.id = p.offline_trip_id WHERE t.name = :'name'));`, { name, member })
  const [join, claim] = (await sql(`SELECT t.invite_token || ' ' || c.token FROM trips t JOIN profiles p ON p.offline_trip_id = t.id JOIN member_claims c ON c.offline_id = p.id WHERE t.name = :'name';`, { name })).split(' ')
  return { join: `${server.site}/join/${join}`, claim: `${server.site}/claim/${claim}` }
}
/** Somebody who can be deleted, in a ledger with 林小華 */
async function somebody(name, trip) {
  const person = { id: crypto.randomUUID(), email: `${randomBytes(4).toString('hex')}@trial.test`, name }
  await sql(`INSERT INTO auth.users VALUES (:'id', :'email', jsonb_build_object('name', :'name'));
    SELECT set_config('request.jwt.claims', json_build_object('sub', :'id')::text, false); SELECT join_trip((SELECT invite_token FROM trips WHERE name = :'trip'));`, { ...person, trip })
  return person
}
const nameOf = ({ id }) => sql(`SELECT display_name FROM profiles WHERE id = :'id';`, { id })
const exists = ({ id }) => sql(`SELECT count(*) FROM auth.users WHERE id = :'id';`, { id }).then(n => n === '1')
const isIn = name => sql(`SELECT count(*) FROM trip_members m JOIN trips t ON t.id = m.trip_id WHERE t.name = :'name' AND m.user_id = '${PEOPLE.hua.id}';`, { name }).then(n => n === '1')
async function paste(phone, text) {
  await phone.page.getByLabel('貼上邀請連結').fill(text)
  await phone.page.getByRole('button', { name: '打開', exact: true }).click()
}

/** A ledger of its own for one test: `owner` made it, `other` joined, and 媽媽 is offline in it with one shared expense. */
async function managed(name, { owner = PEOPLE.hua, other = PEOPLE.mei } = {}) {
  const as = who => `SELECT set_config('request.jwt.claims', '{"sub":"${who.id}"}', false);`
  await sql(`${as(owner)} SELECT create_trip_once(gen_random_uuid(), :'name', NULL, NULL, NULL, NULL, 'dining'); SELECT add_offline_member((SELECT id FROM trips WHERE name = :'name'), '媽媽');
    ${as(other)} SELECT join_trip((SELECT invite_token FROM trips WHERE name = :'name'));`, { name })
  const [id, mom] = (await sql(`SELECT t.id || ' ' || p.id FROM trips t JOIN profiles p ON p.offline_trip_id = t.id WHERE t.name = :'name';`, { name })).split(' ')
  await sql(`${as(owner)} SELECT create_expense_once(gen_random_uuid(), '${id}', '火鍋', 900, 'TWD', '${owner.id}', now(), '${JSON.stringify([owner.id, other.id, mom].map(user_id => ({ user_id, amount: 300 })))}', NULL);`)
  return { id, mom }
}
const one = statement => sql(statement).then(Number)
/** Opens one of the pages of a ledger, from the ledger */
async function openPart(phone, ledger, part, title) {
  await openLedger(phone, ledger)
  await phone.page.getByRole('link', { name: part, exact: true }).click()
  await until(title, () => phone.bar.title === title && phone.bar.swipe)
  await phone.page.getByRole('main').getByRole('button').first().waitFor()
}
const cut = async ({ route }) => { await route.abort(); return true }
/** iOS ends the app, and it is opened again without a connection. */
async function openOffline(phone) { await phone.kill(); phone.onSite = cut; await phone.open() }
/** Signed in, and this ledger and the list are kept */
async function keptLedger(phone, name, who) {
  await signIn(phone, who)
  await openLedger(phone, name)
  const id = await phone.page.evaluate(() => window.location.hash.split('/').at(-1))
  await until('the ledger and the list are kept', () => phone.files.has(id) && phone.files.has('trips'))
  return id
}
const KEPT = /現在連不上。這是 \d+\/\d+ \d\d:\d\d 的資料，只能看，不能記。/
/** As UIRefreshControl does it: it turns until it is told */
const pull = phone => { check(phone.bar.pull, 'cannot be pulled'); phone.turning = true; return phone.swift('pulled', {}) }
const stops = phone => until('it stops turning', () => !phone.turning, 22_000)
/** Waits a moment first: one too many may come late. */
async function felt(phone, times) { await quiet(500); const n = phone.calls.filter(name => name === 'vibrate').length; check(n === times, `vibrated ${n} times, not ${times}`) }
/** On the page 結算. Without an amount it is all that is owed. */
async function repay(phone, amount) {
  await phone.page.getByRole('button', { name: '記錄我已付款' }).first().click()
  const form = phone.page.getByRole('dialog')
  if (amount) await form.getByLabel('金額', { exact: true }).fill(amount)
  await form.getByRole('button', { name: '記錄我已付款' }).click()
}
const scrolled = phone => phone.page.evaluate(() => Math.round(window.scrollY))
/** Scrolls down and answers with where that is */
async function scroll(phone, y = 200) { await phone.page.evaluate(to => window.scrollTo(0, to), y); const at = await scrolled(phone); check(at > 40, `only ${at} to scroll`); return at }
/** Somebody with a list that is longer than the screen. Answers with them and the names of their ledgers. */
async function withManyLedgers(name) {
  const me = await somebody(name, '週五聚餐'), names = Array.from({ length: 14 }, (_, i) => `${name}${String(i).padStart(2, '0')}`)
  for (const ledger of names) await managed(ledger, { owner: me, other: PEOPLE.mei })
  return { me, names }
}
/** The server does it, and its answer is lost. Counts how often it was asked. */
function lose(phone, name) {
  const asked = { times: 0 }
  phone.onSite = async ({ request, send, route }) => { if (!isWrite(request, name)) return false; asked.times++; await send(); await route.abort(); return true }
  return asked
}
/** The server does it, and its answer waits for `go`. */
function hold(phone, name) {
  const held = { go: null, done: false }
  phone.onSite = async ({ request, route, send }) => {
    if (held.go || !isWrite(request, name)) return false
    const answer = await send()
    held.go = async () => { await route.fulfill(answer).catch(() => {}); held.done = true }
    return true
  }
  return held
}
const quiet = ms => new Promise(done => setTimeout(done, ms))

// ---------- Tests ----------

const TESTS = {
  async 'the same amounts as on the website: foreign, not divisible, repaid'(browser) {
    const words = text => text.replace(/\s+/g, '')
    await Promise.all(Object.values(PEOPLE).map(async who => {
      const phone = await iphone(browser)
      await signIn(phone, who)
      const web = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'zh-TW', timezoneId: 'Asia/Taipei' })
      const login = await openSession(who.id, { secret: server.secret, seconds: 3600 })
      await web.addCookies([{ name: 'sb-localhost-auth-token', value: `base64-${Buffer.from(JSON.stringify(login)).toString('base64url')}`, url: server.site }])
      const site = await web.newPage()
      for (const name of ['京都五天', '室友日常', '週五聚餐']) {
        await openLedger(phone, name)
        const id = phone.page.url().split('/').at(-1), summary = phone.page.locator('[data-settlement]')
        const inApp = words(await summary.innerText())
        await site.goto(`${server.site}/trips/${id}`)
        check(inApp === words(await site.locator(`a[href="/trips/${id}/balance"]`).innerText()), `${who.name} ${name}: the line says ${inApp}`)
        await site.goto(`${server.site}/trips/${id}/balance`)
        check(!/收款帳戶/.test(await phone.page.locator('main').innerText()), 'a word about bank accounts')
        await summary.click()
        await until('the settlement', () => phone.bar.title === '結算')
        const amounts = locator => locator.evaluate(box => { box.querySelectorAll('details').forEach(d => { d.open = true }); return box.innerText.match(/NT\$\s*-?[\d,.]+|[¥￥]\s*[\d,.]+/g).map(a => a.replace(/\s/g, '')) })
        const [mine, theirs] = [await amounts(phone.page.locator('main')), await amounts(site.locator('main'))]
        check(mine.length > 5 && mine.join() === theirs.join(), `${who.name} ${name}:\n  app     ${mine}\n  website ${theirs}`)
        if (who === PEOPLE.hua && name === '京都五天') await phone.shot('balance-open')
        check(await phone.page.locator('main').getByText('NT$', { exact: true }).evaluateAll(all => all.every(e => e.getBoundingClientRect().width > 0)), 'an amount without NT$')
        await phone.swift('left', {})
        await summary.waitFor()
        await phone.swift('left', {})
        await phone.page.getByText('京都五天').waitFor()
      }
    }))
  },
  async 'recorded once, and on the page at once'(browser) {
    for (const scheme of ['light', 'dark']) {
      const phone = await iphone(browser, { scheme }), title = `章魚燒${scheme}`
      await signIn(phone)
      await phone.page.getByText('京都五天').waitFor()
      check(phone.bar.title === '我的帳本' && !phone.bar.swipe, JSON.stringify(phone.bar))
      await phone.shot('trips')
      await openLedger(phone, '京都五天')
      await until('the bar of the ledger', () => phone.bar.title === '京都五天' && phone.bar.swipe && phone.bar.left)
      await phone.shot('ledger')
      await fill(phone, title, '1000')
      await until('the bar of the form', () => phone.bar.title === '記一筆' && phone.bar.left === '取消' && !phone.bar.swipe)
      await phone.shot('form')
      await send(phone)
      await listed(phone, title)
      await phone.page.getByRole('dialog').waitFor({ state: 'detached', timeout: 2_000 })
      check(await rows(title) === 1, 'rows')
      await phone.shot('saved')
      check(phone.errors.length === 0, phone.errors.join())
    }
  },
  async 'no answer, the app is ended, sent again: one expense'(browser) {
    await Promise.all(['light', 'dark'].map(async scheme => {
      const phone = await iphone(browser, { scheme }), title = `逾時${scheme}`
      await signIn(phone)
      await openLedger(phone, '室友日常')
      phone.onSite = async ({ request, send }) => { if (!isWrite(request, 'createExpense')) return false; await send(); return true }
      await fill(phone, title)
      await send(phone)
      await phone.page.getByText(UNSURE).waitFor({ timeout: 25_000 })
      await phone.shot('timeout')
      check(await rows(title) === 1, 'it had arrived')
      await phone.kill()
      phone.onSite = async ({ request, route }) => { if (!isWrite(request, 'wasRecorded')) return false; await route.abort(); return true }
      await phone.open()
      await openLedger(phone, '室友日常')
      await phone.page.getByRole('button', { name: '記一筆' }).click()
      check(await phone.page.getByLabel('費用名稱').inputValue() === title, 'what was sent is back')
      await phone.page.getByText(UNSURE).waitFor()
      await send(phone)
      await listed(phone, title)
      check(await rows(title) === 1, `${await rows(title)} rows`)
    }))
  },
  async 'saved, but the page cannot be loaded: says so and catches up'(browser) {
    const phone = await iphone(browser), title = '沒更新'
    await signIn(phone)
    await openLedger(phone, '室友日常')
    let down = false
    phone.onSite = async ({ request, route, url, cors }) => {
      if (isWrite(request, 'createExpense')) down = true
      if (!down || !url.pathname.startsWith('/api/app/')) return false
      await route.fulfill({ status: 503, headers: cors, json: { result: { error: 'x', access: 'unknown' } } })
      return true
    }
    await fill(phone, title)
    await send(phone)
    await phone.page.getByText('已經記到了，但畫面還沒更新').first().waitFor()
    await phone.shot('saved-not-shown')
    phone.onSite = null
    await phone.page.getByRole('button', { name: '再試一次' }).first().click()
    await listed(phone, title)
    check(await phone.page.getByText('畫面還沒更新').count() === 0, 'the note stays')
    check(await rows(title) === 1, 'rows')
  },
  async 'data from before saving never replaces what was saved'(browser) {
    const phone = await iphone(browser), title = '晚到的'
    await signIn(phone)
    await openLedger(phone, '室友日常')
    let old = null
    phone.onSite = async ({ url, send, route }) => {
      if (old || !url.pathname.startsWith('/api/app/trips/')) return false
      const answer = await send()
      old = () => route.fulfill(answer)
      return true
    }
    await phone.page.evaluate(() => { const real = Date.now; Date.now = () => real() + 60_000; window.dispatchEvent(new Event('focus')) })
    await until('the old request', () => old)
    await fill(phone, title)
    await send(phone)
    await until('it is saved', () => rows(title).then(n => n === 1))
    await old()
    await listed(phone, title)
    await new Promise(done => setTimeout(done, 700))
    await listed(phone, title)
  },
  async 'the login ends while typing: signed out of notices, nothing lost, one expense'(browser) {
    await Promise.all(['light', 'dark'].map(async scheme => {
      const phone = await iphone(browser, { scheme }), title = `登入失效${scheme}`
      phone.permission = 'granted'
      await signIn(phone)
      await phone.belongs()
      check(phone.registered, 'registered with iOS')
      await openLedger(phone, '室友日常')
      await fill(phone, title)
      await sql(`DELETE FROM auth.sessions WHERE id = :'id';`, { id: phone.session() })
      await send(phone)
      await phone.page.getByText('登入已經失效', { exact: true }).waitFor()
      await until('unregistered', () => !phone.registered)
      check(await rows(title) === 0, 'nothing was saved')
      await phone.shot('expired')
      await signIn(phone)
      await phone.page.getByText('登入已經失效', { exact: true }).waitFor({ state: 'detached' })
      check(await phone.page.getByLabel('費用名稱').inputValue() === title, 'what was typed is gone')
      await until('registered again', () => phone.registered)
      await send(phone)
      await listed(phone, title)
      check(await rows(title) === 1, 'rows')
    }))
  },
  async 'a token that runs out is renewed without a word'(browser) {
    const phone = await iphone(browser)
    await signIn(phone)
    await openLedger(phone, '週五聚餐')
    const login = JSON.parse(phone.keychain.get('login'))
    phone.keychain.set('login', JSON.stringify({ ...login, expiresAt: 0 }))
    await phone.kill()
    await phone.open()
    await phone.page.getByText('京都五天').waitFor()
    const next = JSON.parse(phone.keychain.get('login'))
    check(next.refresh !== login.refresh && next.expiresAt > Date.now() && next.id === login.id, 'renewed, the same login')
  },
  async 'no new token to be had: not sent, says so, and can be sent later'(browser) {
    const phone = await iphone(browser), title = '沒有送出'
    server.settings.seconds = 62
    await signIn(phone)
    await openLedger(phone, '室友日常')
    server.settings.seconds = 3600
    let asked = 0
    phone.onSite = async ({ url, route }) => { if (url.pathname !== '/auth/v1/token') return false; asked++; await route.abort(); return true }
    await fill(phone, title)
    await new Promise(done => setTimeout(done, 2_500))
    await send(phone)
    await phone.page.getByText('現在連不上，沒有存').waitFor()
    check(asked > 0 && await rows(title) === 0 && phone.keychain.has('login'), 'nothing sent, still signed in')
    phone.onSite = null
    await send(phone)
    await listed(phone, title)
    check(await rows(title) === 1, 'rows')
  },
  async 'somebody else on the same phone sees nothing of the one before'(browser) {
    const phone = await iphone(browser)
    await signIn(phone)
    await openLedger(phone, '京都五天')
    await phone.swift('left', {})
    phone.onSite = async ({ url, route }) => { if (url.pathname !== '/auth/v1/logout') return false; await route.abort(); return true }
    const first = phone.session()
    await signOut(phone)
    await phone.page.getByLabel('信箱').waitFor()
    check(!phone.registered && !phone.keychain.has('login') && phone.keychain.has('leaving'), 'signed out here, still to be told')
    phone.onSite = null
    await signIn(phone, PEOPLE.mei)
    await phone.page.getByText('京都五天').waitFor()
    check(await sql(`SELECT count(*) FROM auth.sessions WHERE id = :'first';`, { first }) === '0', 'the login before has ended')
    await openLedger(phone, '京都五天')
    check((await phone.page.locator('[data-settlement]').innerText()).includes('要給你'), 'seen as 張小美')
  },
  async 'a request of the one before is not sent again as somebody else'(browser) {
    const phone = await iphone(browser)
    await signIn(phone)
    await phone.page.getByText('京都五天').waitFor()
    let old = null, asked = 0
    phone.onSite = async ({ url, route, cors }) => {
      if (url.pathname !== '/api/app/trips') return false
      asked++
      if (old) return false
      old = () => route.fulfill({ status: 401, headers: cors, json: { result: { error: 'x', access: 'login' } } })
      return true
    }
    await phone.page.evaluate(() => { const real = Date.now; Date.now = () => real() + 60_000; window.dispatchEvent(new Event('focus')) })
    await until('the old request', () => old)
    await signOut(phone)
    await signIn(phone, PEOPLE.mei)
    await phone.page.getByText('京都五天').waitFor()
    const before = asked
    await old()
    await new Promise(done => setTimeout(done, 700))
    check(asked === before, 'asked again with the token of the next one')
    check(await phone.page.getByText('京都五天').isVisible() && phone.keychain.has('login'), 'she is not disturbed')
  },
  async 'a tap on a notice that started the app: opened for its login only'(browser) {
    const phone = await iphone(browser)
    phone.permission = 'granted'
    await signIn(phone)
    await phone.page.getByText('京都五天').waitFor()
    await phone.belongs()
    const id = await sql(`SELECT id FROM trips WHERE name = '室友日常';`), tap = { url: `/trips/${id}`, opened: true }
    const at = () => phone.page.evaluate(() => window.location.hash)
    const start = async () => { await phone.kill(); phone.tapped = tap; await phone.open(); await until('it was handed over', () => !phone.tapped) }

    await start()
    await phone.page.getByRole('heading', { name: '費用明細' }).waitFor()
    check(await at() === `#/trips/${id}`, `at ${await at()}`)
    await until('a way back', () => phone.bar.left)
    await phone.swift('left', {})
    await phone.page.getByText('京都五天').waitFor()

    // Not known whose phone it is: not before the server answered
    await phone.page.evaluate(() => localStorage.removeItem('phone-of'))
    let answer = null
    phone.onSite = async ({ request, send, route }) => { if (!isWrite(request, 'saveDevice')) return false; answer = async () => route.fulfill(await send()); return true }
    await start()
    await phone.page.getByText('京都五天').waitFor()
    await until('the server is asked', () => answer)
    check(await at() === '#/trips', 'opened before the answer')
    await answer()
    await phone.page.getByRole('heading', { name: '費用明細' }).waitFor()
    phone.onSite = null

    // Nobody signed in: nor for whoever comes next
    await phone.swift('left', {})
    await signOut(phone)
    await phone.page.getByLabel('信箱').waitFor()
    await until('signed out', () => !phone.keychain.has('login') && !phone.keychain.has('leaving'))
    await start()
    await signIn(phone, PEOPLE.mei)
    await phone.page.getByText('京都五天').waitFor()
    await phone.belongs()
    check(await at() === '#/trips', 'opened for somebody else')
    check(phone.errors.length === 0, phone.errors.join())
  },
  async 'notices refused, then allowed in the settings of the iPhone: registered on coming back'(browser) {
    const phone = await iphone(browser, { app: 'trial-whole' }), { page } = phone
    phone.permission = 'denied'
    await page.getByRole('button', { name: '用信箱登入' }).click()
    await signIn(phone)
    await openSettings(phone)
    await page.getByText('通知已關閉').waitFor()
    await phone.shot('notices-refused')
    await page.getByRole('button', { name: '打開 iPhone 設定' }).click()
    await until('the settings of the iPhone', () => phone.calls.includes('openSettings'))
    check(!phone.registered, 'registered although it is not allowed')
    phone.permission = 'granted'
    await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await page.getByText('通知已開啟').waitFor()
    await phone.belongs()
    check(phone.registered, 'not registered')
    phone.permission = 'denied'
    await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await page.getByText('通知已關閉').waitFor()
    check(phone.errors.length === 0, phone.errors.join())
  },
  async 'a notice never takes away what is being filled in: offered instead, and gone after signing out'(browser) {
    await managed('改設定的')
    for (const scheme of ['light', 'dark']) {
      const phone = await iphone(browser, { scheme }), { page } = phone
      phone.permission = 'granted'
      await signIn(phone)
      await page.getByText('京都五天').waitFor()
      await phone.belongs()
      const idOf = name => sql(`SELECT id FROM trips WHERE name = :'name';`, { name })
      const [target, other, mine] = await Promise.all(['室友日常', '京都五天', '改設定的'].map(idOf))
      const at = () => page.evaluate(() => window.location.hash), go = path => page.evaluate(p => { window.location.hash = p }, path)
      const tap = () => phone.swift('notice', { url: `/trips/${target}`, opened: true })
      const offer = page.getByText('有一則通知'), accept = async () => {
        await page.locator('div', { has: offer }).last().getByRole('button', { name: '打開', exact: true }).click()
        await until('the ledger of the notice', async () => await at() === `#/trips/${target}`)
        await page.getByRole('heading', { name: '費用明細' }).waitFor()
        check(await offer.count() === 0, 'the offer stays')
      }

      // In a window: it has to be inside, or it can neither be seen nor pressed
      await openLedger(phone, '京都五天')
      await fill(phone, '打到一半')
      await tap()
      await page.getByRole('dialog').getByText('有一則通知').waitFor()
      await phone.shot('offer-in-form')
      // Scrolled to its end, the button that sends is above the offer
      await page.getByRole('dialog').evaluate(form => { form.scrollTop = form.scrollHeight })
      const [button, box] = await Promise.all([page.getByRole('button', { name: '新增費用' }), page.getByRole('dialog').getByRole('alert').filter({ has: offer })].map(part => part.boundingBox()))
      await phone.shot('offer-at-end-of-form')
      check(button.y + button.height <= box.y && box.y + box.height <= 746, `the offer covers the button: ${JSON.stringify([button, box])}`)
      check(await at() === `#/trips/${other}` && await page.getByLabel('費用名稱').inputValue() === '打到一半', 'what was typed is gone')
      check(phone.bar.title === '記一筆' && phone.bar.left === '取消', JSON.stringify(phone.bar))
      await page.getByRole('button', { name: '不打開' }).click()
      await offer.waitFor({ state: 'detached' })
      await tap()
      // Closed without opening it: it is still there, now on the page
      await phone.swift('left', {})
      await page.getByRole('dialog').waitFor({ state: 'detached' })
      await offer.waitFor()
      await phone.shot('offer-on-page')
      await accept()

      // The shortest window, on the smallest screen and with large text: the button that sends can still be reached
      await page.setViewportSize({ width: 320, height: 600 })
      const large = await page.addStyleTag({ content: TEXT_200 })
      await go(`/trips/${other}/balance`)
      await page.getByRole('button', { name: '記錄我已付款' }).click()
      const repayment = page.getByRole('dialog')
      await tap()
      await repayment.getByText('有一則通知').waitFor()
      await repayment.evaluate(form => { form.scrollTop = form.scrollHeight })
      await phone.shot('offer-in-repayment')
      const pay = repayment.getByRole('button', { name: '記錄我已付款' })
      const [payBox, offerBox] = await Promise.all([pay, repayment.getByRole('alert').filter({ has: offer })].map(part => part.boundingBox()))
      check(payBox.y >= 0 && payBox.y + payBox.height <= offerBox.y && offerBox.y + offerBox.height <= 600, `the offer covers the button of the repayment: ${JSON.stringify([payBox, offerBox])}`)
      check(await pay.evaluate(button => { const { x, y, width, height } = button.getBoundingClientRect(); return button.contains(document.elementFromPoint(x + width / 2, y + height / 2)) }), 'something lies over the button of the repayment')
      await page.getByRole('button', { name: '不打開' }).click()
      await phone.swift('left', {})
      await repayment.waitFor({ state: 'detached' })
      await large.evaluate(style => style.remove())
      await page.setViewportSize({ width: 390, height: 746 })

      // A window of the browser itself
      await go(`/trips/${mine}/members`)
      await page.getByRole('button', { name: '設定管理者' }).click()
      await tap()
      await page.locator('dialog[open]').getByText('有一則通知').waitFor()
      await accept()

      // On the page itself, also without the keyboard
      for (const [path, label, value] of [['/trips/new', '名稱', '還沒建立'], [`/trips/${mine}/settings`, '名稱', '還沒儲存'], ['/settings', '顯示名稱', '還沒改']]) {
        await go(path)
        const field = page.getByRole('textbox', { name: label }).first()
        await field.fill(value)
        await field.blur()
        await tap()
        await offer.waitFor()
        check(await at() === `#${path}` && await field.inputValue() === value, `${path}: what was typed is gone`)
        await accept()
      }

      // Only looked at: nothing to lose
      await go('/settings')
      await page.getByRole('textbox', { name: '顯示名稱' }).waitFor()
      await tap()
      await until('opened at once', async () => await at() === `#/trips/${target}`)

      await go('/settings')
      await page.getByRole('textbox', { name: '顯示名稱' }).fill('甲')
      await tap()
      await offer.waitFor()
      await page.getByRole('button', { name: '登出' }).click()
      await page.getByLabel('信箱').waitFor()
      check(await offer.count() === 0, 'offered after signing out')
      await signIn(phone, PEOPLE.mei)
      await page.getByText('京都五天').waitFor()
      check(await offer.count() === 0, 'offered to somebody else')
      check(phone.errors.length === 0, phone.errors.join())
    }
  },
  // One test each, so that each can be seen to fail
  ...Object.fromEntries(['deleteAccount', 'joinTrip'].map(what => [`a notice while ${what} waits for its answer: only offered, and the outcome is seen`, async browser => {
    const deleting = what === 'deleteAccount'
    const phone = await iphone(browser), { page } = phone, held = hold(phone, what)
    phone.permission = 'granted'
    const target = await sql("SELECT id FROM trips WHERE name = '週五聚餐';")
    await signIn(phone, deleting ? await somebody('小等', '週五聚餐') : PEOPLE.hua)
    await page.getByText('週五聚餐').waitFor()
    await phone.belongs()
    if (deleting) {
      await openSettings(phone)
      await page.getByRole('button', { name: '刪除帳號' }).click()
      await page.getByRole('button', { name: '確認永久刪除' }).click()
    } else {
      await paste(phone, (await invitedTo('等著加入', '小華舅')).join)
      await page.getByRole('button', { name: '都不是，我是新成員' }).click()
      await page.getByRole('button', { name: '確認加入' }).click()
    }
    await until('it is on its way', () => held.go)
    const at = () => page.evaluate(() => window.location.hash), before = await at()
    await phone.swift('notice', { url: `/trips/${target}`, opened: true })
    await page.getByText('有一則通知').waitFor()
    check(await at() === before, `moved to ${await at()}`)
    await held.go()
    if (deleting) {
      await page.getByText('帳號已經刪除').waitFor()
      check(await page.getByText('有一則通知').count() === 0, 'offered after the account was deleted')
    } else {
      await page.getByRole('heading', { name: '費用明細' }).waitFor()
      check(await at() !== `#/trips/${target}`, 'not in the ledger that was joined')
    }
    check(phone.errors.length === 0, phone.errors.join())
  }])),
  async 'ledgers by year: headings that stay, and the whole dates and name on the page'(browser) {
    const LONG = '和大學同學一起去北海道看雪泡溫泉的跨年自由行'
    const add = (name, start, end) => `SELECT create_trip_once(gen_random_uuid(), '${name}', NULL, ${start}, ${end}, NULL, 'travel');`
    await sql(`SELECT set_config('request.jwt.claims', '{"sub":"${PEOPLE.mei.id}"}', false);
      ${['墾丁', '阿里山', '小琉球', '蘭嶼'].map(name => add(name, "'2031-06-01'", "'2031-06-07'")).join('')}
      ${add(LONG, "'2030-12-30'", "'2031-01-03'")}${add('除夕', "'2030-12-31'", "'2030-12-31'")}${add('元旦', "'2031-01-01'", 'NULL')}${add('賞楓', 'NULL', "'2030-11-20'")}`)
    await Promise.all([['light', 390, 1], ['dark', 390, 1], ['light', 320, 1], ['light', 390, 2], ['light', 320, 2]].map(async ([scheme, width, text]) => {
      const phone = await iphone(browser, { scheme }), { page } = phone, size = `${width}${text === 2 ? '-text200' : ''}`
      await page.setViewportSize({ width, height: 600 })
      await signIn(phone, PEOPLE.mei)
      await page.getByText('墾丁').waitFor()
      if (text === 2) await page.addStyleTag({ content: TEXT_200 })
      await phone.shot(`years-${size}`)
      const headings = await page.getByRole('heading', { level: 2 }).allInnerTexts()
      check(headings.at(-1) === '沒有日期' && ['2031 年', '2030 年'].every(h => headings.includes(h)), headings.join())
      check(headings.slice(0, -1).every((h, i, all) => !i || parseInt(h) < parseInt(all[i - 1])), headings.join())
      const words = (await page.locator('main').innerText()).replace(/\s+/g, ' ')
      for (const part of ['墾丁 6/1 至 6/7 ·', `${LONG} 12/30 至 2031 年 1/3 ·`, '除夕 12/31 ·', '元旦 1/1 起 ·', '賞楓 至 11/20 ·', '室友日常 長期 ·', '週五聚餐 未設定日期 ·']) check(words.includes(part), `missing ${part} in ${words}`)
      const bad = await page.evaluate(async () => {
        const out = [...document.querySelectorAll('section *')].filter(el => !el.closest('svg') && (el.getBoundingClientRect().right > innerWidth + 0.5 || (el.clientWidth && el.scrollWidth > el.clientWidth + 1))).map(el => `${el.textContent.slice(0, 12)} is cut off`)
        for (let y = 0; y <= document.documentElement.scrollHeight - innerHeight; y += 9) {
          window.scrollTo(0, y)
          await new Promise(requestAnimationFrame)
          const section = [...document.querySelectorAll('section')].find(s => s.querySelector('h2') && s.getBoundingClientRect().top <= 0 && s.getBoundingClientRect().bottom > 0)
          if (!section) continue
          const heading = section.querySelector('h2').getBoundingClientRect(), expected = Math.min(0, section.getBoundingClientRect().bottom - heading.height)
          if (Math.abs(heading.top - expected) > 1) out.push(`at ${y} the heading is at ${heading.top}, not ${expected}`)
        }
        if (window.scrollY < 200) out.push('nothing was scrolled')
        window.scrollTo(0, document.querySelectorAll('section')[1].offsetTop + 40)
        return out
      })
      check(!bad.length, `${size}: ${bad.slice(0, 3).join('; ')}`)
      await phone.shot(`years-${size}-scrolled`)

      await openLedger(phone, LONG)
      const text1 = (await page.locator('main').innerText()).replace(/\s+/g, ' ')
      check(text1.startsWith(`${LONG} 2030 年 12/30 至 2031 年 1/3`), text1.slice(0, 80))
      check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'the page scrolls sideways')
      const offCentre = await page.evaluate(() => {
        const middle = el => { const { left, right } = el.getBoundingClientRect(); return (left + right) / 2 }
        const [from, to] = document.querySelectorAll('main p > span > span')
        return from.offsetTop === to.offsetTop ? 0 : Math.max(...[from, to].map(line => Math.abs(middle(line) - middle(from.parentElement))))
      })
      check(offCentre <= 1, `${size}: a line of the dates is ${offCentre}px off the centre`)
      await phone.shot(`years-${size}-page`)
      await phone.swift('left', {})
      await openLedger(phone, '除夕')
      const text2 = (await page.locator('main').innerText()).replace(/\s+/g, ' ')
      check(text2.startsWith('2030 年 12/31'), `a name that fits is only in the bar: ${text2.slice(0, 40)}`)
      check(phone.errors.length === 0, phone.errors.join())
    }))
  },
  async 'after signing out the old token opens nothing'(browser) {
    const phone = await iphone(browser)
    await signIn(phone)
    await phone.page.getByText('京都五天').waitFor()
    const { access } = JSON.parse(phone.keychain.get('login'))
    const ask = () => fetch(`${server.site}/api/app/trips`, { headers: { authorization: `Bearer ${access}` } }).then(r => r.status)
    const before = await ask()
    await signOut(phone)
    await phone.page.getByLabel('信箱').waitFor()
    await until('the server knows', () => !phone.keychain.has('leaving'))
    const after = await ask()
    console.log(`     GET /api/app/trips with the same token: ${before} signed in, ${after} signed out`)
    check(before === 200 && after === 401, `${before}, ${after}`)
  },
  async 'a repayment without an answer: sent again it is still one, and it can be removed'(browser) {
    const phone = await iphone(browser), repayments = () => sql(`SELECT count(*) FROM expenses e JOIN trips t ON t.id = e.trip_id WHERE t.name = '京都五天' AND e.kind = 'settlement';`).then(Number)
    const before = await repayments()
    await signIn(phone)
    await openLedger(phone, '京都五天')
    await phone.page.locator('[data-settlement]').click()
    const record = phone.page.getByRole('button', { name: '記錄我已付款' })
    await record.click()
    await until('a way to close it', () => phone.bar.left === '取消' && /還款給/.test(phone.bar.title))
    check(!/帳戶/.test(await phone.page.getByRole('dialog').innerText()), 'a word about bank accounts')
    await phone.swift('left', {})
    await phone.page.getByRole('dialog').waitFor({ state: 'detached' })
    phone.onSite = async ({ request, send }) => { if (!isWrite(request, 'createSettlement')) return false; await send(); return true }
    await record.click()
    await phone.page.getByLabel('金額', { exact: true }).fill('123')
    const submit = phone.page.getByRole('dialog').getByRole('button', { name: '記錄我已付款' })
    await submit.click()
    await phone.page.getByText(UNSURE).waitFor({ timeout: 25_000 })
    check(await repayments() === before + 1, 'it had arrived')
    phone.onSite = null
    await submit.click()
    await phone.page.getByRole('dialog').waitFor({ state: 'detached' })
    check(await repayments() === before + 1, `${await repayments()} repayments`)
    await phone.swift('left', {})
    await phone.page.getByRole('button', { name: /你還給張小美.*123/s }).first().click()
    await phone.page.getByRole('button', { name: /刪除/ }).waitFor()
  },
  async 'a repayment is confirmed once, and no page from before comes back'(browser) {
    const phone = await iphone(browser), waiting = () => sql(`SELECT count(*) FROM expense_splits s JOIN expenses e ON e.id = s.expense_id WHERE e.kind = 'settlement' AND s.user_id = '${PEOPLE.hua.id}' AND s.approval_status = 'pending';`).then(Number)
    await sql(`SELECT set_config('request.jwt.claims', '{"sub":"${PEOPLE.mei.id}"}', false); SELECT record_settlement(gen_random_uuid(), (SELECT id FROM trips WHERE name = '室友日常'), '${PEOPLE.hua.id}', 7, 'TWD', now());`)
    const before = await waiting()
    await signIn(phone)
    await openLedger(phone, '室友日常')
    await phone.swift('left', {})
    await phone.page.getByRole('link', { name: new RegExp(`待確認還款.*${before}`, 's') }).click()
    await until('the title', () => phone.bar.title === '待確認還款')
    await phone.page.getByText('NT$7', { exact: true }).last().locator('xpath=ancestor::div[.//button][1]').getByRole('button', { name: '確認收款' }).click()
    await phone.page.getByText('NT$7', { exact: true }).first().waitFor({ state: 'detached' })
    check(await waiting() === before - 1, `${await waiting()} of ${before} still wait`)
    await phone.swift('left', {})
    await phone.page.getByRole('link', { name: '待確認還款' }).waitFor()
    phone.onSite = async ({ route, url }) => { if (!/^\/api\/app\/trips\/./.test(url.pathname)) return false; await route.abort(); return true }
    await phone.page.getByRole('link', { name: '室友日常' }).click()
    await phone.page.getByText('現在連不上').waitFor()
    check(await phone.page.locator('[data-settlement]').count() === 0, 'the amounts from before are back')
  },
  async 'what was done in a ledger, and a notice that leads to the repayments'(browser) {
    for (const scheme of ['light', 'dark']) {
      const phone = await iphone(browser, { scheme })
      await signIn(phone)
      await openLedger(phone, '京都五天')
      await phone.page.locator('[data-settlement]').click()
      await phone.page.getByRole('heading', { name: /要給/ }).first().waitFor()
      await phone.shot('balance')
      await phone.swift('left', {})
      await phone.page.getByRole('link', { name: '操作紀錄' }).click()
      await phone.page.getByRole('listitem').filter({ hasText: '拉麵午餐' }).waitFor()
      check(phone.bar.title === '操作紀錄' && phone.bar.swipe, JSON.stringify(phone.bar))
      await phone.page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished)))
      await phone.shot('activity')
      await phone.page.evaluate(() => { window.location.hash = '/review' })
      await until('the repayments', () => phone.bar.title === '待確認還款')
      await phone.page.getByRole('main').waitFor()
      await phone.shot('review')
      check(phone.errors.length === 0, phone.errors.join())
    }
  },
  async 'a new ledger without an answer: sent again it is one, and back leads to the list'(browser) {
    for (const scheme of ['light', 'dark']) {
      const phone = await iphone(browser, { scheme }), name = `新帳本${scheme}`, ledgers = () => sql(`SELECT count(*) FROM trips WHERE name = :'name';`, { name }).then(Number)
      await signIn(phone)
      const link = phone.page.getByRole('link', { name: '新帳本' }).first()
      await link.click()
      await until('the title', () => phone.bar.title === '新帳本' && phone.bar.left)
      await phone.page.getByLabel('名稱').waitFor()
      await phone.shot('new-trip')
      await phone.page.getByLabel('名稱').fill(name)
      if (await phone.page.getByRole('switch').getAttribute('aria-checked') === 'true') await phone.page.getByRole('switch').click()
      phone.onSite = async ({ request, send, route }) => { if (!isWrite(request, 'createTrip')) return false; await send(); await route.abort(); return true }
      const submit = phone.page.getByRole('button', { name: '建立', exact: true })
      await submit.click()
      await phone.page.getByText('不確定有沒有建立').waitFor()
      check(await ledgers() === 1, 'it had arrived')
      phone.onSite = null
      await submit.click()
      await phone.page.getByRole('heading', { name: '費用明細' }).waitFor()
      check(await ledgers() === 1, `${await ledgers()} ledgers`)
      await phone.swift('left', {})
      await link.waitFor()
      await phone.page.getByRole('link', { name: new RegExp(name) }).waitFor()
      check(phone.errors.length === 0, phone.errors.join())
    }
  },
  async 'an invite link: choose who you are, no answer, and it is not taken for a failure'(browser) {
    for (const scheme of ['light', 'dark']) {
      const phone = await iphone(browser, { scheme }), name = `邀請${scheme}`, { join } = await invitedTo(name, '小華哥')
      await signIn(phone)
      await paste(phone, 'https://example.com/join/x')
      await phone.page.getByText('這裡面沒有邀請連結').waitFor()
      await paste(phone, `${server.site}/join/00000000-0000-4000-8000-000000000000`)
      await phone.page.getByRole('heading', { name: '連結已失效' }).waitFor()
      await phone.shot('link-gone')
      await phone.page.getByRole('button', { name: '回到帳本清單' }).click()

      phone.onSite = async ({ url, route }) => { if (!url.pathname.startsWith('/api/app/join/')) return false; await route.abort(); return true }
      await paste(phone, `一起記帳：${join}`)
      await phone.page.getByText('現在連不上').waitFor()
      check(await phone.page.getByText('失效').count() === 0, 'no connection is not a bad link')
      phone.onSite = null
      await phone.page.getByRole('button', { name: '再試一次' }).first().click()
      await phone.page.getByRole('button', { name: /小華哥/ }).waitFor()
      await phone.shot('join-pick')
      await phone.page.getByRole('button', { name: '都不是，我是新成員' }).click()
      await phone.page.getByRole('button', { name: '確認加入' }).waitFor()
      await phone.shot('join')
      await phone.page.getByRole('button', { name: '回去選名字' }).click()
      await phone.page.getByRole('button', { name: /小華哥/ }).click()
      await phone.page.getByRole('heading', { name: '你是「小華哥」嗎？' }).waitFor()
      await phone.shot('join-confirm')
      phone.onSite = async ({ request, send, route }) => { if (!isWrite(request, 'joinTrip')) return false; await send(); await route.abort(); return true }
      await phone.page.getByRole('button', { name: '對，我是「小華哥」' }).click()
      await phone.page.getByText('不確定有沒有加入').waitFor()
      check(await isIn(name), 'it had arrived')
      phone.onSite = null
      await phone.page.getByRole('button', { name: '對，我是「小華哥」' }).click()
      await phone.page.getByRole('heading', { name: '費用明細' }).waitFor()
      await phone.swift('left', {})
      await phone.page.getByRole('link', { name }).waitFor()
      check(await phone.page.getByLabel('貼上邀請連結').inputValue() === '', 'a link that worked is still there')
      await paste(phone, join)
      await phone.page.getByText('你已經在這本帳本裡了').waitFor()
      check(phone.errors.length === 0, phone.errors.join())
    }
  },
  async 'a tapped invite link: opens its page and joins nobody, and is only offered over a form'(browser) {
    for (const scheme of ['light', 'dark']) {
      const phone = await iphone(browser, { scheme }), { page } = phone, name = `點開${scheme}`, { join, claim } = await invitedTo(name, '小華妹')
      const at = () => page.evaluate(() => window.location.hash), pathOf = link => `#${new URL(link).pathname}`
      const field = page.getByLabel('貼上邀請連結'), offer = page.getByText('有一條邀請連結')
      let sent = 0
      phone.onSite = async ({ request }) => { if (isWrite(request, 'joinTrip') || isWrite(request, 'claimMember')) sent++; return false }
      await signIn(phone)
      await page.getByText('京都五天').waitFor()
      await phone.swift('link', { url: 'https://example.com/join/00000000-0000-4000-8000-000000000000' })
      await phone.swift('link', { url: `${server.site}/join/invalid` })
      await quiet(300)
      check(await at() === '#/trips' && await field.inputValue() === '', `a link that is none: at ${await at()}`)

      await phone.swift('link', { url: join })
      await page.getByRole('button', { name: /小華妹/ }).waitFor()
      check(await at() === pathOf(join), `at ${await at()}`)
      // Once more: still there, with what was chosen
      await page.getByRole('button', { name: /小華妹/ }).click()
      await phone.swift('link', { url: join })
      await quiet(500)
      check(await page.getByRole('heading', { name: '你是「小華妹」嗎？' }).count() === 1, 'the same link again changed the page')
      await phone.swift('left', {})
      await field.waitFor()
      check(await field.inputValue() === join, 'not in the field')
      await phone.swift('link', { url: claim })
      await page.getByRole('heading', { name: '以「小華妹」的身分加入' }).waitFor()
      check(sent === 0 && !await isIn(name), 'joined without a button')

      await phone.swift('left', {})
      await openLedger(phone, '京都五天')
      await fill(phone, '打到一半')
      const before = await at()
      await phone.swift('link', { url: join })
      await page.getByRole('dialog').getByText('有一條邀請連結').waitFor()
      await phone.shot('offer-invite')
      check(await at() === before && await page.getByLabel('費用名稱').inputValue() === '打到一半', 'what was typed is gone')
      await page.getByRole('dialog').getByRole('button', { name: '打開', exact: true }).click()
      await page.getByRole('button', { name: /小華妹/ }).waitFor()
      check(await at() === pathOf(join) && await offer.count() === 0 && sent === 0, 'not opened by the offer')
      check(phone.errors.length === 0, phone.errors.join())
    }
  },
  async 'a tapped invite link waits for the login: signed out, closed and locked'(browser) {
    for (const scheme of ['light', 'dark']) {
      const phone = await iphone(browser, { scheme }), name = `先點再登入${scheme}`, { join } = await invitedTo(name, '小華姨')
      phone.permission = 'granted'
      const waits = () => phone.page.getByText('登入後會打開邀請'), opened = () => phone.page.getByRole('button', { name: /小華姨/ }).waitFor()
      await phone.page.getByLabel('信箱').waitFor()
      check(await waits().count() === 0, 'says so without an invite')
      await phone.swift('link', { url: join })
      await waits().waitFor()
      await phone.shot('sign-in-invited')
      await signIn(phone)
      await opened()
      check(await phone.page.getByText('有一條邀請連結').count() === 0, 'only offered after signing in')
      await phone.swift('left', {})
      await phone.page.getByText('京都五天').waitFor()

      // It starts the app
      await phone.kill()
      phone.linked = { url: join }
      await phone.open()
      await opened()

      await phone.kill()
      phone.linked = { url: join }
      phone.locked = true
      await phone.open()
      await phone.page.getByText('請先把手機解鎖').waitFor()
      phone.locked = false
      await phone.page.getByRole('button', { name: '再試一次' }).click()
      await opened()

      // Waiting is over once the app is closed: then it is in the field
      await phone.swift('left', {})
      await signOut(phone)
      await waits().waitFor({ state: 'detached' })
      await phone.page.getByLabel('信箱').waitFor()
      await phone.swift('link', { url: join })
      await waits().waitFor()
      await phone.kill()
      await phone.open()
      await signIn(phone)
      await phone.page.getByText('京都五天').waitFor()
      check(await phone.page.getByLabel('貼上邀請連結').inputValue() === join, 'not in the field')
      check(!await isIn(name) && phone.errors.length === 0, `joined, or ${phone.errors.join()}`)
    }
  },
  async 'an invite link of somebody whose login ended is not for the next person'(browser) {
    const { claim } = await invitedTo('不給別人看', '小華公')
    for (const how of ['tapped', 'open', 'closed']) {
      const phone = await iphone(browser), at = () => phone.page.evaluate(() => window.location.hash)
      await signIn(phone)
      await phone.page.getByText('京都五天').waitFor()
      const tap = async () => { await phone.swift('link', { url: claim }) }
      if (how === 'open') { await tap(); await phone.page.getByRole('heading', { name: '以「小華公」的身分加入' }).waitFor() }
      await sql(`DELETE FROM auth.sessions WHERE id = :'id';`, { id: phone.session() })
      await phone.page.evaluate(() => { const real = Date.now; Date.now = () => real() + 4_000_000; window.dispatchEvent(new Event('focus')) })
      await phone.page.getByText('登入已經失效', { exact: true }).waitFor()
      if (how !== 'open') { await tap(); await phone.page.getByText('登入後會打開邀請').waitFor() }
      if (how === 'closed') { await phone.kill(); await phone.open() }
      let asked = 0
      phone.onSite = async ({ url }) => { if (url.pathname.startsWith('/api/app/claim/')) asked++; return false }
      await signIn(phone, PEOPLE.mei)
      // The list of the one before has the same ledger, and lies under the sign-in page until then
      await phone.page.getByLabel('信箱').waitFor({ state: 'detached' })
      await phone.page.getByText('京都五天').waitFor()
      await quiet(500)
      check(await at() === '#/trips' && asked === 0 && await phone.page.getByText('小華公').count() === 0, `${how}: somebody else gets it, at ${await at()}`)
      check(await phone.page.getByLabel('貼上邀請連結').inputValue() === '', `${how}: it is in the field`)
      check(phone.errors.length === 0, phone.errors.join())
    }
  },
  async 'a link of one member, used without an answer: looks first before it says 失效'(browser) {
    for (const scheme of ['light', 'dark']) {
      const phone = await iphone(browser, { scheme }), name = `專屬${scheme}`, { claim } = await invitedTo(name, '小華弟')
      await signIn(phone)
      await paste(phone, claim)
      await phone.page.getByRole('heading', { name: '以「小華弟」的身分加入' }).waitFor()
      await phone.shot('claim')
      phone.onSite = async ({ request, send, route }) => { if (!isWrite(request, 'claimMember')) return false; await send(); await route.abort(); return true }
      await phone.page.getByRole('button', { name: '確認', exact: true }).click()
      await phone.page.getByText('不確定有沒有接手').waitFor()
      check(await isIn(name), 'it had arrived')
      await phone.kill()
      phone.onSite = null
      await phone.open()
      await paste(phone, claim)
      await phone.page.getByText('還不知道有沒有接手成功').waitFor()
      await phone.shot('claim-again')
      await phone.page.getByRole('button', { name: '看看結果' }).click()
      await phone.page.getByRole('heading', { name: '費用明細' }).waitFor()
      check(phone.bar.title === name, phone.bar.title)
      await phone.swift('left', {})
      await paste(phone, claim)
      await phone.page.getByRole('heading', { name: '連結已失效' }).waitFor()
      check(phone.errors.length === 0, phone.errors.join())
    }
  },
  async 'a link that did not work does not open an older ledger of the same name'(browser) {
    const phone = await iphone(browser), { page } = phone, name = '年年同名', old = await invitedTo('去年那本', '小華伯')
    await sql(`SELECT set_config('request.jwt.claims', '{"sub":"${PEOPLE.hua.id}"}', false); SELECT claim_offline_member('${old.claim.split('/').at(-1)}');`)
    const { claim } = await invitedTo(name, '小華伯')
    await sql(`UPDATE activity_logs SET created_at = now() - interval '1 year' WHERE trip_id = (SELECT id FROM trips WHERE name = '去年那本'); UPDATE trips SET name = :'name' WHERE name = '去年那本';`, { name })
    await signIn(phone)
    await paste(phone, claim)
    // Lost on the way there, and then the link is replaced
    phone.onSite = async ({ request, route }) => { if (!isWrite(request, 'claimMember')) return false; await route.abort(); return true }
    await page.getByRole('button', { name: '確認', exact: true }).click()
    await page.getByText('不確定有沒有接手').waitFor()
    await sql(`DELETE FROM member_claims WHERE token = '${claim.split('/').at(-1)}';`)
    phone.onSite = null
    await page.getByRole('button', { name: '確認', exact: true }).click()
    await until('an answer', async () => phone.bar.title !== '加入帳本' || await page.getByText('連結已失效').count() > 0)
    await quiet(500)
    check(phone.bar.title === '加入帳本', `opened ${phone.bar.title}`)
  },
  async 'the settings: a name, and no photo'(browser) {
    for (const scheme of ['light', 'dark']) {
      const phone = await iphone(browser, { scheme }), me = await somebody(`小安${scheme}`, '週五聚餐'), { page } = phone
      await signIn(phone, me)
      await openSettings(phone)
      await page.getByText(me.email).waitFor()
      check(!/帳戶|銀行/.test(await page.locator('main').innerText()), 'a word about bank accounts')
      await phone.shot('settings')
      phone.onSite = async ({ request, send, route }) => { if (!isWrite(request, 'updateDisplayName')) return false; await send(); await route.abort(); return true }
      await page.getByLabel('顯示名稱', { exact: true }).last().fill(`安安${scheme}`)
      const save = page.getByRole('button', { name: '儲存', exact: true })
      await save.click()
      await page.getByText(UNSURE).waitFor()
      const words = await page.getByRole('alert').innerText()
      check(/重新載入/.test(words) && !/重新整理/.test(words), words)
      phone.onSite = null
      await save.click()
      await page.getByText('已更新').waitFor()
      check(await nameOf(me) === `安安${scheme}`, await nameOf(me))

      check(await page.locator('main img, input[type=file]').count() === 0, 'a photo')
      check(phone.errors.length === 0, phone.errors.join())
    }
  },
  async 'an account is deleted: nothing of it stays on the phone, and the ledger stays'(browser) {
    for (const scheme of ['light', 'dark']) {
      const phone = await iphone(browser, { scheme }), me = await somebody(`小別${scheme}`, '週五聚餐'), { page } = phone
      await signIn(phone, me)
      await page.evaluate(() => { localStorage.setItem('sent:trip:x', '{}'); localStorage.setItem('invite', 'x') })
      await openSettings(phone)
      await page.getByRole('button', { name: '刪除帳號' }).click()
      await page.getByText('無法復原').waitFor()
      await phone.shot('delete')
      await page.getByRole('button', { name: '確認永久刪除' }).click()
      await page.getByText('帳號已經刪除').waitFor()
      await phone.shot('deleted')
      check(!await exists(me) && await nameOf(me) === '已刪除使用者', 'not deleted')
      await until('the login is gone', () => !phone.keychain.has('login') && !phone.keychain.has('leaving'))
      const left = await page.evaluate(() => Object.keys(localStorage))
      check(left.join() === 'deletion', `left: ${left}`)
      await signIn(phone)
      await page.getByText('週五聚餐').waitFor()
      check(await page.evaluate(() => localStorage.getItem('deletion')) === null, 'still about the one before')
      check(phone.errors.length === 0, phone.errors.join())
    }
  },
  async 'an account deleted without an answer: may be gone, and nobody is told to sign in again'(browser) {
    const phone = await iphone(browser), me = await somebody('小斷', '週五聚餐'), { page } = phone
    await signIn(phone, me)
    await openSettings(phone)
    phone.onSite = async ({ request, send, route }) => { if (!isWrite(request, 'deleteAccount')) return false; await send(); await route.abort(); return true }
    await page.getByRole('button', { name: '刪除帳號' }).click()
    await page.getByRole('button', { name: '確認永久刪除' }).click()
    await page.getByText(UNSURE).waitFor()
    check(!await exists(me), 'it had arrived')
    await page.getByRole('button', { name: '重新載入' }).click()
    await page.getByText('帳號可能已經刪除').waitFor()
    await phone.shot('maybe-deleted')
    check(await page.getByText('登入已經失效').count() === 0 && !phone.keychain.has('login'), 'asked to sign in again')
  },
  async 'an account not deleted because the login had ended: says so, and nothing is forgotten'(browser) {
    const phone = await iphone(browser), me = await somebody('小未刪', '週五聚餐'), { page } = phone
    server.settings.seconds = 66
    await signIn(phone, me)
    await openSettings(phone)
    await page.getByRole('button', { name: '刪除帳號' }).waitFor()
    server.settings.seconds = 3600
    await page.evaluate(() => localStorage.setItem('sent:trip:x', '{}'))
    await sql(`DELETE FROM auth.sessions WHERE user_id = '${me.id}';`)
    const asked = lose(phone, 'deleteAccount')
    await quiet(6_500)
    await page.getByRole('button', { name: '刪除帳號' }).click()
    await page.getByRole('button', { name: '確認永久刪除' }).click()
    await page.getByText(/^(登入已經失效|帳號可能已經刪除)$/).waitFor()
    check(await page.getByText('帳號可能已經刪除').count() === 0 && asked.times === 0 && await exists(me), `sent ${asked.times} times`)
    check(await page.evaluate(() => localStorage.getItem('sent:trip:x')) === '{}', 'a form was forgotten')
    await page.getByText('帳號沒有刪除').waitFor()
  },
  async 'an account that is still there after deleting had no answer: nobody hears later that it may be gone'(browser) {
    const phone = await iphone(browser), me = await somebody('小還在', '週五聚餐'), { page } = phone
    await signIn(phone, me)
    await openSettings(phone)
    // Lost on the way there
    phone.onSite = async ({ request, route }) => { if (!isWrite(request, 'deleteAccount')) return false; await route.abort(); return true }
    await page.getByRole('button', { name: '刪除帳號' }).click()
    await page.getByRole('button', { name: '確認永久刪除' }).click()
    await page.getByText(UNSURE).waitFor()
    await page.getByRole('button', { name: '重新載入' }).click()
    await page.getByText(UNSURE).waitFor({ state: 'detached' })
    await page.getByRole('button', { name: '登出' }).click()
    await page.getByLabel('信箱').waitFor()
    check(await page.getByText('可能已經刪除').count() === 0 && await exists(me), 'may be gone')
  },
  async 'a link that was pasted: gone after signing out, kept when the login ended'(browser) {
    const phone = await iphone(browser), { join } = await invitedTo('留著連結', '小華姊'), { page } = phone
    await signIn(phone)
    await paste(phone, join)
    await page.getByRole('button', { name: /小華姊/ }).waitFor()
    await phone.swift('left', {})
    check(await page.getByLabel('貼上邀請連結').inputValue() === join, 'not kept')
    const login = JSON.parse(phone.keychain.get('login'))
    await sql(`DELETE FROM auth.sessions WHERE id = '${login.id}';`)
    phone.keychain.set('login', JSON.stringify({ ...login, expiresAt: 0 }))
    await phone.kill()
    const again = await phone.open()
    await again.getByText('登入已經失效', { exact: true }).waitFor()
    await signIn(phone)
    check(await again.getByLabel('貼上邀請連結').inputValue() === join, 'lost with the login')
    await signOut(phone)
    await again.getByLabel('信箱').waitFor()
    await signIn(phone, PEOPLE.mei)
    check(await again.getByLabel('貼上邀請連結').inputValue() === '', 'somebody else sees it')
  },
  async 'joined or taken over after the page was left: nobody is moved, and no link is taken'(browser) {
    for (const [kind, name] of [['joinTrip', '晚到加入'], ['claimMember', '晚到接手']]) {
      for (const change of ['page', 'person']) {
        const phone = await iphone(browser), { page } = phone, ledger = `${name}${change}`, { join, claim } = await invitedTo(ledger, '小華叔')
        let go = null, done = false
        phone.onSite = async ({ request, route, send }) => { if (!isWrite(request, kind)) return false; go = async () => { await route.fulfill(await send()).catch(() => {}); done = true }; return true }
        await signIn(phone)
        await paste(phone, kind === 'joinTrip' ? join : claim)
        if (kind === 'joinTrip') {
          await page.getByRole('button', { name: '都不是，我是新成員' }).click()
          await page.getByRole('button', { name: '確認加入' }).click()
        } else await page.getByRole('button', { name: '確認', exact: true }).click()
        await until('it is on its way', () => go)
        await phone.swift('left', {})
        await page.getByLabel('貼上邀請連結').waitFor()
        if (change === 'person') {
          await signOut(phone)
          await signIn(phone, PEOPLE.mei)
        }
        await page.getByLabel('貼上邀請連結').fill('新的內容')
        await page.evaluate(() => localStorage.setItem('invite', '新的連結'))
        await go()
        await until('the answer', () => done)
        await quiet(500)
        check(phone.bar.title === '我的帳本' && await page.evaluate(() => localStorage.getItem('invite')) === '新的連結', `${ledger}: at ${phone.bar.title}`)
      }
    }
  },
  ...Object.fromEntries([['joinTrip', '晚到有加入'], ['claimMember', '晚到有接手']].map(([kind, name]) => [`${kind} answered after the page was left: the list has it, and only that link is used up`, async browser => {
    const phone = await iphone(browser), { page } = phone, { join, claim } = await invitedTo(name, '小華嬸'), link = kind === 'joinTrip' ? join : claim
    const held = hold(phone, kind)
    await signIn(phone)
    await paste(phone, link)
    if (kind === 'joinTrip') {
      await page.getByRole('button', { name: '都不是，我是新成員' }).click()
      await page.getByRole('button', { name: '確認加入' }).click()
    } else await page.getByRole('button', { name: '確認', exact: true }).click()
    await until('it is on its way', () => held.go)
    await phone.swift('left', {})
    await page.getByText('週五聚餐').waitFor()
    const field = page.getByLabel('貼上邀請連結')
    check(await field.inputValue() === link && await page.getByRole('link', { name }).count() === 0, `${name}: before the answer`)
    await held.go()
    await page.getByRole('link', { name }).waitFor({ timeout: 8_000 })
    check(phone.bar.title === '我的帳本', `${name}: at ${phone.bar.title}`)
    check(await field.inputValue() === '' && await page.evaluate(() => localStorage.getItem('invite')) === null, `${name}: the used link is still there`)
    // The same link again: not 失效, it worked
    await paste(phone, link)
    if (kind === 'joinTrip') await page.getByText('你已經在這本帳本裡了').waitFor()
    else {
      await page.getByRole('button', { name: '看看結果' }).click()
      await page.getByRole('heading', { name: '費用明細' }).waitFor()
    }
    check(phone.errors.length === 0, phone.errors.join())
  }])),
  // One test each, so that each can be seen to fail
  ...Object.fromEntries(['deleteTrip', 'unbindMember', 'createTrip'].map(what => [`${what} answered after the page was left: nobody is moved, and the page is up to date`, async browser => {
    const other = '週五聚餐'
    const phone = await iphone(browser), { page } = phone, name = `離開後${what}`, held = hold(phone, what)
    page.on('dialog', dialog => dialog.accept())
    if (what === 'deleteTrip') await managed(name)
    if (what === 'unbindMember') {
      const { claim } = await invitedTo(name, '小華姑')
      await sql(`SELECT set_config('request.jwt.claims', '{"sub":"${PEOPLE.hua.id}"}', false); SELECT claim_offline_member('${claim.split('/').at(-1)}');
        UPDATE trip_members SET is_manager = true WHERE user_id = '${PEOPLE.hua.id}' AND trip_id = (SELECT id FROM trips WHERE name = :'name');`, { name })
    }
    await signIn(phone)
    if (what === 'deleteTrip') {
      await openPart(phone, name, '設定', '帳本設定')
      await page.getByRole('button', { name: '刪除帳本' }).click()
    } else if (what === 'unbindMember') {
      await openPart(phone, name, '2 人', '成員')
      await page.getByRole('button', { name: /綁定自「小華姑」/ }).click()
      await page.getByRole('button', { name: '解除綁定' }).click()
      await page.getByRole('button', { name: '確定解除' }).click()
    } else {
      await page.getByRole('link', { name: '新帳本', exact: true }).click()
      await page.getByLabel('名稱').fill(name)
      if (await page.getByRole('switch').getAttribute('aria-checked') === 'true') await page.getByRole('switch').click()
      await page.getByRole('button', { name: '建立', exact: true }).click()
    }
    await until('it is on its way', () => held.go)
    // To the list, and on to a form in another ledger
    await page.evaluate(() => { window.location.hash = '/trips' })
    await page.getByRole('link', { name: other }).waitFor()
    if (what !== 'createTrip') await openLedger(phone, other)
    if (what !== 'createTrip') await fill(phone, '打到一半')
    const before = phone.bar.title
    await held.go()
    await until('the answer', () => held.done)
    await quiet(1_000)
    check(phone.bar.title === before, `${what}: at ${phone.bar.title}`)
    if (what !== 'createTrip') {
      check(await page.getByLabel('費用名稱').inputValue() === '打到一半', `${what}: the form is gone`)
      await page.evaluate(() => { window.location.hash = '/trips' })
      await page.getByRole('link', { name: other }).waitFor()
      await until(`${what}: gone from the list`, async () => await page.getByRole('link', { name }).count() === 0)
    } else await page.getByRole('link', { name }).waitFor({ timeout: 8_000 })
    check(phone.errors.length === 0, phone.errors.join())
  }])),
  async 'two links of one member without an answer: both are remembered after leaving the page'(browser) {
    const phone = await iphone(browser), { page } = phone, name = '兩條連結', { id } = await managed(name), part = '4 人含 2 位臨時成員'
    await sql(`SELECT set_config('request.jwt.claims', '{"sub":"${PEOPLE.hua.id}"}', false); SELECT add_offline_member('${id}', '爸爸');`)
    await signIn(phone)
    await openPart(phone, name, part, '成員')
    const unsure = async who => {
      await page.getByRole('button', { name: `${who}（臨時成員）` }).click()
      await page.getByRole('button', { name: /產生專屬綁定連結/ }).waitFor()
      await quiet(300)
      return page.getByText(UNSURE).count()
    }
    lose(phone, 'createMemberClaim')
    for (const who of ['媽媽', '爸爸']) {
      await unsure(who)
      await page.getByRole('button', { name: /產生專屬綁定連結/ }).click()
      await page.getByText(UNSURE).waitFor()
      await phone.swift('left', {})
    }
    phone.onSite = null
    const seen = []
    for (const who of ['媽媽', '爸爸']) { seen.push(await unsure(who)); await phone.swift('left', {}) }
    await phone.swift('left', {})
    await page.getByRole('link', { name: part }).click()
    for (const who of ['媽媽', '爸爸']) { seen.push(await unsure(who)); await phone.swift('left', {}) }
    check(seen.join() === '1,1,1,1', `remembered before and after leaving: ${seen}`)
  },
  async 'a link of one member: no share sheet after leaving, and each unseen answer is remembered'(browser) {
    const phone = await iphone(browser), { page } = phone, name = '連結離開', { id, mom } = await managed(name)
    const count = member => one(`SELECT count(*) FROM member_claims WHERE offline_id = '${member}';`)
    await sql(`SELECT set_config('request.jwt.claims', '{"sub":"${PEOPLE.hua.id}"}', false); SELECT add_offline_member('${id}', '爸爸'); SELECT add_offline_member('${id}', '阿姨'); SELECT add_offline_member('${id}', '阿伯');`)
    const make = page.getByRole('button', { name: /產生專屬綁定連結/ }), card = who => page.getByRole('button', { name: `${who}（臨時成員）` })
    await signIn(phone)
    await openPart(phone, name, '6 人含 4 位臨時成員', '成員')
    // Before the answer the card is closed, or another one is open by then, or the page is left
    const openAnother = async () => { await card('阿姨').click(); await until('the other card', () => phone.bar.title === '阿姨') }
    for (const [who, leave] of [['阿伯', openAnother], ['媽媽', async () => {}], ['爸爸', async () => { await phone.swift('left', {}); await page.getByRole('heading', { name: '費用明細' }).waitFor() }]]) {
      const held = hold(phone, 'createMemberClaim')
      await card(who).click()
      await make.click()
      await until('it is on its way', () => held.go)
      await phone.swift('left', {})
      await card(who).waitFor()
      await leave()
      await held.go()
      await until('the answer', () => held.done)
      await quiet(500)
      check(phone.shared.length === 0, `${who}: a share sheet out of nowhere`)
      if (leave === openAnother) {
        check(phone.bar.title === '阿姨' && await page.getByLabel('專屬綁定連結').count() === 0 && await make.isEnabled(), 'the link of 阿伯 with 阿姨')
        await phone.swift('left', {})
        await card(who).waitFor()
      }
      phone.onSite = null
    }
    check(await count(mom) === 1, 'the link was made')
    await page.getByRole('link', { name: '6 人含 4 位臨時成員' }).click()
    for (const who of ['媽媽', '阿伯', '爸爸']) {
      await card(who).click()
      await page.getByText(UNSURE).waitFor()
      check(await make.isDisabled(), `${who}: another one without looking`)
      await phone.swift('left', {})
    }
    await card('阿姨').click()
    await make.waitFor()
    check(await page.getByText(UNSURE).count() === 0 && await make.isEnabled(), '阿姨: nothing was asked for her')
    await phone.swift('left', {})
    // iOS ends the app
    await phone.kill()
    const again = await phone.open(), made = again.getByRole('button', { name: /產生專屬綁定連結/ }), its = who => again.getByRole('button', { name: `${who}（臨時成員）` })
    await openPart(phone, name, '6 人含 4 位臨時成員', '成員')
    await its('媽媽').click()
    await again.getByText(UNSURE).waitFor()
    await again.getByRole('button', { name: '重新載入' }).click()
    await again.getByText('之前給過的連結可能失效了').waitFor()
    check(await made.isEnabled(), '媽媽: looked, and still not allowed')
    await phone.swift('left', {})
    await its('媽媽').click()
    await made.waitFor()
    check(await again.getByText(UNSURE).count() === 0, '媽媽: looked already')
    await phone.swift('left', {})
    await its('爸爸').click()
    await again.getByText(UNSURE).waitFor()
    // Somebody else signs in, and then the first one again
    await again.evaluate(() => { window.location.hash = '/trips' })
    await again.getByText('京都五天').waitFor()
    await signOut(phone)
    await signIn(phone, PEOPLE.mei)
    await again.getByText('京都五天').waitFor()
    check(await again.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('link-asked')).length) === 0, 'kept for somebody else')
    check(phone.errors.length === 0, phone.errors.join())
  },
  async 'an account deleted halfway: only the rest of it can be done'(browser) {
    const phone = await iphone(browser), me = await somebody('小半', '週五聚餐'), { page } = phone
    await sql(`UPDATE profiles SET display_name = '已刪除使用者', deleted_at = now() WHERE id = :'id';`, me)
    await signIn(phone, me)
    await openSettings(phone)
    await page.getByText('帳號還沒有刪除完').waitFor()
    await phone.shot('half-deleted')
    check(await page.getByLabel('顯示名稱').count() === 0, 'a form that cannot be saved')
    await page.getByRole('button', { name: '刪除帳號' }).click()
    await page.getByRole('button', { name: '確認永久刪除' }).click()
    await page.getByText('帳號已經刪除').waitFor()
    check(!await exists(me), 'still there')
  },
  async 'the ledger itself: name, dates, currency, a manager; each page in both colours'(browser) {
    for (const scheme of ['light', 'dark']) {
      const phone = await iphone(browser, { scheme }), { page } = phone, name = `設定${scheme}`, { id } = await managed(name)
      await signIn(phone)
      await openPart(phone, name, '設定', '帳本設定')
      await page.getByLabel('帳本名稱').waitFor()
      await phone.shot('trip-settings')
      const asked = lose(phone, 'updateTripInfo')
      await page.getByLabel('帳本名稱').fill(`${name}改`)
      await page.getByRole('button', { name: '單日' }).click()
      await page.getByLabel('日期', { exact: true }).fill('2026-12-31')
      const save = page.getByRole('button', { name: '儲存名稱和日期' })
      await save.click()
      await page.getByText(UNSURE).waitFor()
      check(asked.times === 1 && phone.bar.title === '帳本設定', `sent ${asked.times} times, at ${phone.bar.title}`)
      phone.onSite = null
      await save.click()
      await until('back at the ledger with its new name', () => phone.bar.title === `${name}改`)
      check(await sql(`SELECT start_date || ' ' || end_date FROM trips WHERE id = '${id}';`) === '2026-12-31 2026-12-31', 'the dates')

      await page.getByRole('link', { name: '設定', exact: true }).click()
      await page.getByRole('button', { name: '＋ 開啟外幣記帳' }).click()
      await page.getByLabel('匯率').fill('0.25')
      await page.getByRole('button', { name: '開啟', exact: true }).click()
      await page.getByRole('button', { name: '更新匯率' }).waitFor()
      await until('the currency', async () => await sql(`SELECT foreign_currency || ' ' || exchange_rate::float FROM trips WHERE id = '${id}';`) === 'JPY 0.25')
      // Somebody else was faster: says so, in words of this page, and keeps theirs
      await sql(`UPDATE trips SET exchange_rate = 0.3 WHERE id = '${id}';`)
      await page.locator('input[type=number]').fill('0.26')
      await page.getByRole('button', { name: '更新匯率' }).click()
      const told = await page.getByRole('alert').innerText()
      check(/0\.3/.test(told) && /回到上一頁/.test(told) && !/關閉/.test(told), told)

      await page.getByRole('button', { name: '設定管理者' }).click()
      await until('the sheet', () => phone.bar.left === '關閉' && !phone.bar.swipe)
      await page.getByRole('switch').click()
      await until('the manager', async () => await one(`SELECT count(*) FROM trip_members WHERE trip_id = '${id}' AND is_manager;`) === 1)
      await page.locator('dialog').getByText('管理者', { exact: true }).waitFor()
      await phone.shot('managers')
      await phone.swift('left', {})
      await page.locator('dialog').waitFor({ state: 'detached' })
      await until('the page again', () => phone.bar.title === '帳本設定')
      check(phone.errors.length === 0, phone.errors.join())
    }
  },
  async 'a ledger is deleted without an answer: asked first, sent once, and never said to be done'(browser) {
    const phone = await iphone(browser), { page } = phone, name = '要刪的帳本', { id } = await managed(name)
    const left = () => one(`SELECT count(*) FROM trips WHERE id = '${id}';`)
    let question = '', yes = false
    page.on('dialog', dialog => { question = dialog.message(); return yes ? dialog.accept() : dialog.dismiss() })
    await signIn(phone)
    await openPart(phone, name, '設定', '帳本設定')
    const button = page.getByRole('button', { name: '刪除帳本' }), asked = lose(phone, 'deleteTrip')
    await button.click()
    check(/所有費用與分帳資料都會一併刪除/.test(question) && asked.times === 0 && await left() === 1, `after 取消: ${question}`)
    yes = true
    await button.click()
    await page.getByText(UNSURE).waitFor()
    await quiet(1_500)
    check(asked.times === 1 && await left() === 0, `sent ${asked.times} times`)
    check(phone.bar.title === '帳本設定', 'it looks as if it was done')
    await phone.shot('trip-delete-unsure')
    phone.onSite = null
    await page.getByRole('button', { name: '重新載入' }).click()
    await page.getByText('找不到這本帳本').waitFor()
    await page.getByRole('button', { name: '回到帳本清單' }).click()
    await page.getByText('京都五天').waitFor()
    check(await page.getByText(name).count() === 0, 'still on the list')
  },
  async 'the members: the invite goes to the share sheet, somebody offline is added and removed'(browser) {
    for (const scheme of ['light', 'dark']) {
      const phone = await iphone(browser, { scheme }), { page } = phone, name = `成員${scheme}`, { id } = await managed(name)
      await signIn(phone)
      await openPart(phone, name, '3 人含 1 位臨時成員', '成員')
      check(!/帳戶|銀行/.test(await page.locator('main').innerText()), 'a word about bank accounts')
      await phone.shot('members')
      await page.getByRole('button', { name: '傳送邀請連結' }).click()
      const invite = `${server.site}/join/${await sql(`SELECT invite_token FROM trips WHERE id = '${id}';`)}`
      await until('the share sheet', () => phone.shared.join() === invite)
      phone.mayShare = false
      await page.getByRole('button', { name: '傳送邀請連結' }).click()
      await page.getByLabel('請手動複製這條連結').waitFor()
      await page.getByRole('button', { name: '新增臨時成員' }).click()
      await until('the form', () => phone.bar.title === '新增臨時成員' && phone.bar.left === '取消')
      await page.getByLabel('名字').fill('阿公')
      await phone.shot('member-add')
      await page.getByRole('button', { name: '新增', exact: true }).click()
      await page.getByRole('button', { name: '阿公（臨時成員）' }).click()
      await until('their card', () => phone.bar.title === '阿公')
      await phone.shot('member')
      await page.getByLabel('名字').fill('外公')
      await page.getByRole('button', { name: '儲存名字' }).click()
      await page.getByRole('button', { name: '外公（臨時成員）' }).click()
      await page.getByRole('button', { name: '刪除這位成員' }).click()
      await page.getByRole('button', { name: '確定刪除' }).click()
      await page.getByRole('button', { name: '外公（臨時成員）' }).waitFor({ state: 'detached' })
      check(await one(`SELECT count(*) FROM profiles WHERE offline_trip_id = '${id}';`) === 1, 'somebody else is gone')
      check(phone.errors.length === 0, phone.errors.join())
    }
  },
  async 'a link of one member without an answer: not sent again before looking, and never shown as one'(browser) {
    for (const scheme of ['light', 'dark']) {
      const phone = await iphone(browser, { scheme }), { page } = phone, name = `專屬連結${scheme}`, { id, mom } = await managed(name)
      const token = () => sql(`SELECT token FROM member_claims WHERE offline_id = '${mom}';`)
      await signIn(phone)
      await openPart(phone, name, '3 人含 1 位臨時成員', '成員')
      await page.getByRole('button', { name: '媽媽（臨時成員）' }).click()
      await page.getByRole('button', { name: '產生專屬綁定連結' }).click()
      await until('the share sheet', async () => phone.shared.join() === `${server.site}/claim/${await token()}`)
      await page.getByRole('button', { name: '再傳一次同一條連結' }).click()
      await until('the same link again', () => phone.shared.length === 2 && phone.shared[0] === phone.shared[1])
      await phone.shot('claim-link')
      const first = await token(), asked = lose(phone, 'createMemberClaim'), again = page.getByRole('button', { name: /產生專屬綁定連結/ })
      await again.click()
      await page.getByText(UNSURE).waitFor()
      await quiet(1_500)
      const second = await token()
      check(asked.times === 1 && second !== first, `sent ${asked.times} times`)
      check(await again.isDisabled(), 'can be sent again without looking')
      check(await page.getByLabel('專屬綁定連結').count() === 0, 'a link that ended is still shown')
      await page.getByRole('alert').scrollIntoViewIfNeeded()
      await phone.shot('claim-link-unsure')
      // Closing the card is no way around it
      await phone.swift('left', {})
      await page.getByRole('button', { name: '媽媽（臨時成員）' }).click()
      await page.getByText(UNSURE).waitFor()
      check(await again.isDisabled(), 'can be sent again after closing the card')
      phone.onSite = null
      await page.getByRole('button', { name: '重新載入' }).click()
      await page.getByText('之前給過的連結可能失效了').waitFor()
      check(await token() === second && phone.shared.length === 2, 'looking made another one')
      await again.click()
      await until('the new link', async () => phone.shared.length === 3 && phone.shared[2] === `${server.site}/claim/${await token()}`)

      // Lost again, and meanwhile 媽媽 was merged: there is nobody left to make a link for
      lose(phone, 'createMemberClaim')
      await again.click()
      await page.getByText(UNSURE).waitFor()
      phone.onSite = null
      await sql(`SELECT set_config('request.jwt.claims', '{"sub":"${PEOPLE.hua.id}"}', false);
        SELECT merge_offline_member('${id}', '${mom}', '${PEOPLE.mei.id}', p ->> 'version', p -> 'choices') FROM (SELECT to_jsonb(preview_member_merge('${id}', '${mom}', '${PEOPLE.mei.id}', '{}')) AS p) AS seen;`)
      await page.getByRole('button', { name: '重新載入' }).click()
      await page.getByText('這位臨時成員已經不在了').waitFor()
      check(await again.isDisabled(), 'a link for nobody')
    }
  },
  async 'merged and undone without an answer: sent once each, and not said to be done'(browser) {
    for (const scheme of ['light', 'dark']) {
      const phone = await iphone(browser, { scheme }), { page } = phone, name = `合併${scheme}`, { id } = await managed(name)
      const bound = () => one(`SELECT count(*) FROM member_bindings WHERE trip_id = '${id}';`), merges = () => one(`SELECT count(*) FROM member_merges WHERE trip_id = '${id}';`)
      await signIn(phone)
      await openPart(phone, name, '3 人含 1 位臨時成員', '成員')
      await page.getByRole('button', { name: '合併重複成員' }).click()
      await phone.shot('merge-who')
      await page.locator('dialog').getByRole('button', { name: '媽媽' }).click()
      await page.locator('dialog').getByText('張小美').click()
      await phone.shot('merge-pick')
      await page.getByRole('button', { name: '下一步，看金額怎麼變' }).click()
      const confirm = page.getByRole('button', { name: '把「媽媽」合併到 張小美' })
      await confirm.waitFor()
      check(!/帳戶|銀行/.test(await page.locator('dialog').innerText()) && await bound() === 0, 'the preview')
      await phone.shot('merge-preview')
      let asked = lose(phone, 'mergeOfflineMember')
      await confirm.click()
      await page.getByText('不確定有沒有完成').waitFor()
      await quiet(1_500)
      check(asked.times === 1 && await merges() === 1, `merged ${await merges()} times, asked ${asked.times}`)
      check(await page.getByText('合併好了').count() === 0, 'said to be done')
      phone.onSite = null
      await confirm.click()
      await page.getByRole('heading', { name: '合併好了' }).waitFor()
      check(await merges() === 1, 'merged twice')
      await phone.shot('merge-done')
      await page.getByRole('button', { name: '知道了' }).click()

      await page.getByRole('button', { name: '張小美（綁定自「媽媽」）' }).click()
      await page.getByRole('button', { name: '復原合併' }).click()
      const apart = page.getByRole('button', { name: '把「媽媽」分開' })
      await apart.waitFor()
      check(await bound() === 1, 'undone before it was confirmed')
      await phone.shot('unbind')
      asked = lose(phone, 'unbindMember')
      await apart.click()
      await page.getByText(UNSURE).waitFor()
      await quiet(1_500)
      check(asked.times === 1 && await bound() === 0, `asked ${asked.times} times`)
      check(await page.getByText('復原好了').count() === 0, 'said to be done')
      phone.onSite = null
      await apart.click()
      await page.getByText('這位已經復原過了').waitFor()
      await phone.swift('left', {})
      await page.getByRole('button', { name: '媽媽（臨時成員）' }).waitFor()
      check(await merges() === 1 && phone.errors.length === 0, phone.errors.join())
    }
  },
  async 'a member without the right: no name, no deleting, no merging, no link of one member'(browser) {
    const phone = await iphone(browser), { page } = phone, name = '別人的帳本'
    await managed(name, { owner: PEOPLE.mei, other: PEOPLE.hua })
    await signIn(phone)
    await openPart(phone, name, '設定', '帳本設定')
    await page.getByRole('button', { name: '＋ 開啟外幣記帳' }).waitFor()
    for (const label of ['刪除帳本', '設定管理者', '儲存名稱和日期']) check(await page.getByRole('button', { name: label }).count() === 0, label)
    await phone.shot('trip-settings-member')
    await phone.swift('left', {})
    await page.getByRole('link', { name: '3 人含 1 位臨時成員' }).click()
    await page.getByRole('button', { name: '合併重複成員' }).click()
    await page.getByText('請帳本建立者（張小美）或管理者處理').waitFor()
    await page.getByRole('button', { name: '知道了' }).click()
    check(await page.getByRole('button', { name: '設定管理者' }).count() === 0, '設定管理者')
    await page.getByRole('button', { name: '媽媽（臨時成員）' }).click()
    await page.getByLabel('名字').waitFor()
    check(await page.getByRole('dialog').getByRole('button', { name: /專屬綁定連結|自己的帳號加入了/ }).count() === 0, 'a link of one member')
  },
  async 'blocked, then reported: the name goes, no amount moves, and it all comes back'(browser) {
    await Promise.all(['light', 'dark'].map(async scheme => {
      const phone = await iphone(browser, { scheme }), { page } = phone, name = `要封鎖的${scheme}`, short = PEOPLE.mei.id.slice(0, 4)
      const me = await somebody(`小封${scheme}`, '週五聚餐'), { id } = await managed(name, { owner: me, other: PEOPLE.mei })
      await sql(`SELECT set_config('request.jwt.claims', '{"sub":"${PEOPLE.mei.id}"}', false);
        SELECT create_expense_once(gen_random_uuid(), '${id}', '難聽的', 1000, 'TWD', '${PEOPLE.mei.id}', now(), '${JSON.stringify([{ user_id: me.id, amount: 1000 }])}', NULL);`)
      const back = async title => { await phone.swift('left', {}); await until(title, () => phone.bar.title === title) }
      /** The ledger as it is the moment it opens: nothing from before may be shown first */
      const look = async () => { await openLedger(phone, name); return (await page.locator('main').innerText()).replace(/\s+/g, ' ') }
      const amounts = text => text.match(/NT\$ ?[\d,.]+/g).join()
      const openMei = async () => {
        await openPart(phone, name, '3 人含 1 位臨時成員', '成員')
        await page.getByRole('button', { name: /張小美/ }).click()
      }
      const dialog = page.getByRole('dialog')
      await signIn(phone, me)
      const before = await look()
      check(before.includes('張小美') && before.includes('難聽的'), before)
      await back('我的帳本')

      await openMei()
      await dialog.getByRole('button', { name: '封鎖這位成員' }).click()
      check((await dialog.innerText()).includes('金額不會變'), 'says first what it does')
      await phone.shot('block-asking')
      await dialog.getByRole('button', { name: '確定封鎖' }).click()
      await dialog.waitFor({ state: 'detached' })
      await page.getByText(`已封鎖的成員 ${short}`).first().waitFor()
      await back(name)
      await back('我的帳本')
      const blocked = await look()
      check(!/張小美|難聽的/.test(blocked) && blocked.includes(`已封鎖的成員 ${short}`), blocked)
      check(amounts(blocked) === amounts(before), `amounts: ${amounts(blocked)}, before ${amounts(before)}`)
      await phone.shot('blocked')
      await page.getByRole('button', { name: /已收起的費用/ }).click()
      await dialog.getByRole('button', { name: /^看原文/ }).click()
      await dialog.getByText('難聽的').waitFor()
      await phone.shot('blocked-original')
      await phone.swift('left', {})
      await dialog.waitFor({ state: 'detached' })
      await back('我的帳本')

      await openSettings(phone)
      await page.getByText(`已封鎖的成員 ${short}`).waitFor()
      await phone.shot('blocked-settings')
      await page.getByRole('button', { name: /^解除封鎖/ }).click()
      await page.getByText('沒有封鎖任何人。').waitFor()
      await back('我的帳本')
      const unblocked = await look()
      check(unblocked === before, `unblocked: ${unblocked}`)
      await back('我的帳本')

      await openMei()
      await dialog.getByRole('button', { name: '檢舉這位成員' }).click()
      await dialog.getByRole('button', { name: '送出檢舉' }).click()
      await dialog.getByText('已收到檢舉').waitFor()
      await phone.swift('left', {})
      await dialog.waitFor({ state: 'detached' })
      await back(name)
      await back('我的帳本')
      // Of whom was only reported the name goes, not what they wrote
      const reported = await look()
      check(!reported.includes('張小美') && reported.includes(`已檢舉的成員 ${short}`) && reported.includes('難聽的'), reported)
      check(amounts(reported) === amounts(before), `amounts: ${amounts(reported)}`)
      await back('我的帳本')
      await openSettings(phone)
      await page.getByText('檢舉後收起了 1 筆').waitFor()
      await page.getByRole('button', { name: '全部不再收起' }).click()
      await page.getByRole('button', { name: '確定不再收起' }).click()
      await page.getByText('檢舉後收起了').waitFor({ state: 'detached' })
      await back('我的帳本')
      const shown = await look()
      check(shown === before, `shown again: ${shown}`)
      check(phone.errors.length === 0, phone.errors.join())
    }))
  },
  async 'reports: an expense, a member, the ledger, an entry; without an answer and sent again it is one'(browser) {
    for (const scheme of ['light', 'dark']) {
      const phone = await iphone(browser, { scheme }), { page } = phone, name = `要檢舉的${scheme}`
      // Somebody of their own: what is reported is hidden from them in every ledger, also of the tests next to this one
      const me = await somebody(`小檢${scheme}`, '週五聚餐'), { id, mom } = await managed(name, { owner: PEOPLE.mei, other: me })
      const kept = () => sql(`SELECT coalesce(string_agg(r.kind || ' ' || (SELECT count(*) FROM report_snapshots s WHERE s.report_id = r.id), ', ' ORDER BY r.kind), '') FROM reports r WHERE r.trip_id = '${id}';`)
      const report = async button => {
        await button.click()
        const asked = page.getByRole('group', { name: /檢舉/ })
        check(/會對你收起來.*不會顯示名字和內容.*設定/s.test(await asked.innerText()), await asked.innerText())
        await asked.getByRole('button', { name: '送出檢舉' }).click()
      }
      await signIn(phone, me)
      await openLedger(phone, name)
      await page.getByRole('button', { name: /火鍋/ }).click()
      const asked = lose(phone, 'sendReport')
      await report(page.getByRole('button', { name: '檢舉這筆費用' }))
      await page.getByText('不確定有沒有送到').waitFor()
      check(asked.times === 1 && await kept() === 'expense 1', await kept())
      await phone.shot('report-unsure')
      phone.onSite = null
      await page.getByRole('button', { name: '送出檢舉' }).click()
      await page.getByText('已收到檢舉').waitFor()
      check(await kept() === 'expense 1', await kept())
      await phone.shot('report-sent')
      // Its own 關閉 is in the native bar
      await phone.swift('left', {})
      await page.getByRole('dialog').waitFor({ state: 'detached' })

      await page.getByRole('link', { name: '設定', exact: true }).click()
      await report(page.getByRole('button', { name: '檢舉這本帳本的名稱' }))
      await page.getByText('已收到檢舉').waitFor()
      await phone.swift('left', {})
      await page.getByRole('link', { name: '操作紀錄' }).click()
      await page.getByRole('button', { name: /檢舉這筆紀錄/ }).first().waitFor()
      await phone.shot('report-activity')
      await report(page.getByRole('button', { name: /檢舉這筆紀錄/ }).first())
      await page.getByText('已收到檢舉').waitFor()
      await phone.swift('left', {})
      await page.getByRole('link', { name: '3 人含 1 位臨時成員' }).click()
      for (const member of [/張小美/, '媽媽（臨時成員）']) {
        await page.getByRole('button', { name: member }).click()
        await report(page.getByRole('dialog').getByRole('button', { name: /^檢舉這位成員/ }))
        await page.getByText('已收到檢舉').waitFor()
        await phone.shot(`report-${typeof member === 'string' ? 'offline' : 'member'}`)
        await phone.swift('left', {})
        await page.getByRole('dialog').waitFor({ state: 'detached' })
      }
      check(await kept() === 'activity 1, expense 1, member 1, member 1, trip 1', await kept())
      check(await one(`SELECT count(*) FROM reports WHERE target_id = '${mom}';`) === 1, 'the offline member')
      check(phone.errors.length === 0, phone.errors.join())
    }
  },
  async 'Apple, new and without a name: asked to choose one, and never shown by address'(browser) {
    await Promise.all(['light', 'dark'].map(async scheme => {
      const phone = await iphone(browser, { scheme }), { page } = phone, apple = { sub: `new-${scheme}`, email: `${scheme}@privaterelay.appleid.com` }
      phone.providers = true
      await page.reload()
      await phone.shot('sign-in')
      await page.getByRole('button', { name: '使用 Apple 登入' }).click()
      await until('the window was closed', () => phone.calls.includes('signInWithApple'))
      check(await page.getByRole('alert').count() === 0 && !phone.keychain.has('login'), 'closing the window is no error')
      phone.apple = apple
      await page.getByRole('button', { name: '使用 Apple 登入' }).click()
      await page.getByText(/朋友現在看到的你是「新成員 \w{4}」/).waitFor()
      await phone.shot('unnamed')
      await page.getByRole('link', { name: /改成你的名字/ }).click()
      await page.getByText('還沒有名稱').waitFor()
      check(!(await page.getByRole('region', { name: '顯示名稱' }).innerText()).includes('@'), 'an address')
      // This trial has no keys for Apple, so nothing could be kept
      await page.getByText('Apple 登入的資料還沒有存好').waitFor()
      await phone.shot('settings-apple')
      await page.getByLabel('顯示名稱', { exact: true }).last().fill('小安')
      await page.getByRole('button', { name: '儲存' }).click()
      await page.getByText('已更新').waitFor()
      await page.getByText('還沒有名稱').waitFor({ state: 'detached' })
      check(phone.errors.length === 0, phone.errors.join())
    }))
  },
  async 'Apple, with a name: it is taken over, and nobody is asked'(browser) {
    const phone = await iphone(browser), { page } = phone
    phone.providers = true
    phone.apple = { sub: 'named', email: 'named@trial.test', toApp: '王小明' }
    await page.reload()
    const held = hold(phone, 'saveAppleGrant')
    await page.getByRole('button', { name: '使用 Apple 登入' }).click()
    await page.getByText('還沒有帳本').waitFor()
    await until('the name is sent', () => held.go)
    check(await page.getByText('朋友現在看到的你').count() === 0, 'asked while it is on its way')
    await held.go()
    await openSettings(phone)
    await until('the name', async () => await page.locator('#display_name').inputValue() === '王小明')
    // The version came along: saving right away is not taken for an old page
    await page.locator('#display_name').fill('小明')
    await page.getByRole('button', { name: '儲存' }).click()
    await page.getByText('已更新').waitFor()
  },
  async 'Apple is linked: the same ledgers with it, the phone keeps its notices, and another account is not merged'(browser) {
    const me = await somebody('小連', '週五聚餐'), phone = await iphone(browser), { page } = phone
    phone.providers = true
    phone.permission = 'granted'
    await page.reload()
    await signIn(phone, me)
    await openSettings(phone)
    const before = phone.session()
    await page.getByRole('button', { name: '連結 Apple' }).click()
    await until('the window was closed', () => phone.calls.includes('signInWithApple'))
    check(await page.getByRole('region', { name: '登入帳號' }).getByRole('alert').count() === 0, 'closing the window is no error')
    phone.apple = { sub: 'linked', email: 'hidden@privaterelay.appleid.com' }
    await page.getByRole('button', { name: '連結 Apple' }).click()
    await page.getByText('已連結').waitFor()
    await phone.shot('linked')
    check(phone.session() !== before, 'the same login')
    await until('the old login is signed out', async () => await one(`SELECT count(*) FROM auth.sessions WHERE id = '${before}';`) === 0)
    await phone.belongs()
    await page.getByRole('button', { name: '登出' }).click()
    await page.getByRole('button', { name: '使用 Apple 登入' }).click()
    await page.getByText('週五聚餐').waitFor()
    await signOut(phone)
    await page.getByLabel('信箱').waitFor()
    await signIn(phone, PEOPLE.mei)
    await openSettings(phone)
    await page.getByRole('button', { name: '連結 Apple' }).click()
    await page.getByText('已經用在另一個 ShareMoney 帳號').waitFor()
    // Nothing is missing: signing out and in with Apple would lead to the other account
    const calls = phone.calls.filter(call => call === 'read').length
    await page.evaluate(() => { window.dispatchEvent(new Event('online')) })
    await until('it has looked again', () => phone.calls.filter(call => call === 'read').length > calls)
    await quiet(1000)
    check(await page.getByText('還沒有存好').count() === 0, 'asks to sign in with Apple, although it was refused')
    await phone.shot('link-taken')
  },
  async 'Apple cannot be revoked: nothing is deleted, then deleted all the same, and told what is left'(browser) {
    for (const scheme of ['light', 'dark']) {
      const me = await somebody(`小蘋${scheme}`, '週五聚餐'), phone = await iphone(browser, { scheme }), { page } = phone
      phone.providers = true
      phone.apple = { sub: `leaves-${scheme}`, email: me.email }
      await page.reload()
      await page.getByRole('button', { name: '使用 Apple 登入' }).click()
      await openSettings(phone)
      await page.getByRole('button', { name: '刪除帳號' }).click()
      check(await page.getByRole('button', { name: '還是要刪除' }).count() === 0, 'offered before it was tried')
      await page.getByRole('button', { name: '確認永久刪除' }).click()
      await page.getByText('所以帳號沒有刪除').waitFor()
      await phone.shot('apple-kept')
      // Our own try may have revoked it: the iPhone says so, and the person still has to finish
      phone.appleSays = 'revoked'
      await phone.swift('appleRevoked', {})
      await quiet(300)
      check(await exists(me) && phone.keychain.has('login'), 'deleted or signed out')
      await page.getByRole('button', { name: '還是要刪除' }).click()
      await page.getByText('Apple 那邊還留著授權').waitFor()
      await phone.shot('apple-left')
      check(!await exists(me), 'not deleted')
      await until('nothing of it stays', () => !phone.keychain.has('login') && !phone.keychain.has('apple-unsaved'))
    }
  },
  async 'stopped using Apple on the iPhone: signed out, and told why'(browser) {
    const phone = await iphone(browser), { page } = phone
    phone.providers = true
    phone.apple = { sub: 'stops', email: 'stops@trial.test' }
    await page.reload()
    await page.getByRole('button', { name: '使用 Apple 登入' }).click()
    await page.getByText('還沒有帳本').waitFor()
    phone.appleSays = 'revoked'
    await phone.swift('appleRevoked', {})
    await page.getByText('停用了 Apple 登入').waitFor()
    check(!phone.keychain.has('login'), 'still signed in')
  },
  async 'without a connection from the start: words and a way on, no white page'(browser) {
    const phone = await iphone(browser)
    await signIn(phone)
    await phone.page.getByText('京都五天').waitFor()
    await phone.kill()
    phone.files.clear()
    phone.onSite = async ({ route }) => { await route.abort(); return true }
    await phone.open()
    await phone.page.getByText('現在連不上，還沒有載入。').waitFor()
    phone.onSite = null
    await phone.page.getByRole('main').getByRole('button', { name: '再試一次' }).click()
    await phone.page.getByText('京都五天').waitFor()
  },
  async 'opened without a connection: the last ledgers with their time, nothing to send, and the real ones once it is back'(browser) {
    await Promise.all(['light', 'dark'].map(async scheme => {
      const phone = await iphone(browser, { scheme }), name = `離線${scheme}`
      const { id } = await managed(name, { owner: PEOPLE.mei, other: PEOPLE.hua })
      await keptLedger(phone, name)
      await openOffline(phone)
      const { page } = phone, buttons = () => page.locator('button, input, select, textarea').evaluateAll(all => all.map(e => e.textContent.trim()))
      const go = path => page.evaluate(to => { window.location.hash = to }, path)
      await page.getByText(KEPT).waitFor()
      check((await buttons()).join() === '再試一次', `the list: ${await buttons()}`)
      check(await page.getByText('資料可能不是最新').count() === 0, 'said twice')
      await phone.shot('offline-list')
      await openLedger(phone, name)
      await until('the name in the bar', () => phone.bar.title === name)
      check(!/記一筆|設定|操作紀錄/.test(await page.locator('body').innerText()), 'something to send on the ledger')
      check(await page.getByText(KEPT).evaluate(e => e.getBoundingClientRect().top >= 0), 'the line is not at the top')
      await phone.shot('offline-ledger')
      await page.getByRole('button', { name: /火鍋/ }).click()
      // All there are, also its own 關閉, which the bar shows instead
      const inDetails = (await page.getByRole('dialog').locator('button, a, input, select, textarea').evaluateAll(all => all.map(e => e.textContent.trim()))).join()
      check(inDetails === '關閉', `something to send on the details: ${inDetails}`)
      await phone.shot('offline-details')
      await phone.swift('left', {})
      await page.locator('[data-settlement]').click()
      await page.getByText(/的金額，付款前請先連上網確認/).first().waitFor()
      check((await buttons()).join() === '再試一次', `the settlement: ${await buttons()}`)
      await phone.shot('offline-settlement')
      for (const path of ['/settings', '/review', `/trips/${id}/members`]) { await go(path); await page.getByText('這一頁要連線才看得到').waitFor() }
      await phone.shot('offline-other')
      await go(`/trips/${id}`)
      await page.getByText(KEPT).waitFor()
      phone.onSite = null
      await page.getByRole('button', { name: '再試一次' }).click()
      await page.getByRole('button', { name: '記一筆' }).waitFor()
      check(await page.getByText(KEPT).count() === 0, 'the line stays')
      check(phone.errors.length === 0, phone.errors.join())
    }))
  },
  async 'opened without a connection: nothing that is too old, of another kind or unreadable, and locked is said'(browser) {
    const phone = await iphone(browser), name = '離線過期'
    await managed(name)
    const id = await keptLedger(phone, name), good = new Map(phone.files)
    const change = over => phone.files.set(id, JSON.stringify({ ...JSON.parse(good.get(id)), ...over }))
    const nothing = async what => {
      await openOffline(phone)
      await phone.page.evaluate(to => { window.location.hash = to }, `/trips/${id}`)
      await phone.page.getByText('現在連不上，還沒有載入。').waitFor()
      check(!(await phone.page.locator('body').innerText()).includes('火鍋'), what)
      phone.files = new Map(good)
    }
    change({ at: Date.now() - 8 * 24 * 60 * 60_000 }); await nothing('too old')
    change({ v: 0 }); await nothing('another version')
    phone.files.set(id, '{'); await nothing('not JSON')
    phone.filesLocked = true
    await openOffline(phone)
    await phone.page.getByText('請先把手機解鎖').waitFor()
    await phone.shot('offline-locked')
    phone.filesLocked = false
    await phone.page.getByRole('button', { name: '再試一次' }).click()
    await phone.page.getByText(KEPT).waitFor()
  },
  async 'without a connection nobody sees what was kept for somebody else'(browser) {
    const phone = await iphone(browser), name = '離線換人'
    const me = await somebody('小離', '週五聚餐')
    await managed(name, { owner: me, other: PEOPLE.mei })
    await keptLedger(phone, name, me)
    await phone.swift('left', {})
    await signOut(phone)
    await until('the files are gone', () => phone.files.size === 0)
    await signIn(phone, PEOPLE.hua)
    await phone.page.getByText('京都五天').waitFor()
    await until('the list of the other one is kept', () => phone.files.has('trips'))
    await openOffline(phone)
    await phone.page.getByText(KEPT).waitFor()
    check(!(await phone.page.locator('body').innerText()).includes(name), 'the ledger of somebody else')
  },
  async 'blocked on the website: once the app was there again, the old name is not seen without a connection'(browser) {
    const phone = await iphone(browser), name = '離線封鎖'
    const me = await somebody('小擋', '週五聚餐'), { id } = await managed(name, { owner: me, other: PEOPLE.mei })
    await keptLedger(phone, name, me)
    check(phone.files.get(id).includes('張小美'), 'her name was not there')
    await sql(`INSERT INTO member_blocks (blocker_id, blocked_id) VALUES (:'id', '${PEOPLE.mei.id}');`, me)
    await phone.kill(); await phone.open()
    await until('the old files are gone', () => phone.files.has('trips') && ![...phone.files.values()].some(file => file.includes('張小美')))
    await openOffline(phone)
    await phone.page.getByText(KEPT).waitFor()
    check(!(await phone.page.locator('body').innerText()).includes('張小美'), 'her name')
  },
  async 'sent without an answer: what the server says right after is not there without a connection'(browser) {
    const phone = await iphone(browser), name = '離線逾時'
    await managed(name)
    const id = await keptLedger(phone, name)
    // It never arrives: the server keeps saying what was there before.
    phone.onSite = async ({ request, route }) => { if (!isWrite(request, 'createExpense')) return false; await route.abort(); return true }
    await fill(phone, '還不知道'); await send(phone)
    await phone.page.getByText(UNSURE).waitFor()
    await phone.swift('left', {})
    await phone.swift('left', {})
    await openLedger(phone, name)
    await quiet(1_000)
    check(!phone.files.has(id), 'it was kept')
    await phone.kill(); await phone.open()
    await openLedger(phone, name)
    await quiet(1_000)
    check(!phone.files.has(id), 'it was kept after the app was opened again')
    await openOffline(phone)
    await phone.page.evaluate(to => { window.location.hash = to }, `/trips/${id}`)
    await phone.page.getByText('現在連不上，還沒有載入。').waitFor()
  },
  async 'going back leads to where it was left, and what is opened starts at the top'(browser) {
    const phone = await iphone(browser), { page } = phone, { me, names } = await withManyLedgers('回原位')
    const back = async what => { await phone.swift('left', {}); await what.waitFor() }
    const inList = page.getByRole('link', { name: names[7] }), inLedger = page.getByRole('heading', { name: '費用明細' })
    await page.addStyleTag({ content: 'main { padding-bottom: 600px !important }' })
    await signIn(phone, me)
    await inList.waitFor()
    const list = await scroll(phone, 400)
    await openLedger(phone, names[7])
    check(await scrolled(phone) === 0, 'the ledger does not start at the top')
    // Not so far that the way to the settlement is off the screen: pressing it would scroll it back first.
    const ledger = await scroll(phone, 45)
    check((await page.locator('[data-settlement]').boundingBox()).y >= 0, 'the way to the settlement is off the screen')
    await page.locator('[data-settlement]').click()
    await until('the settlement', () => phone.bar.title === '結算')
    check(await scrolled(phone) === 0, 'the settlement does not start at the top')
    await scroll(phone, 90)
    await back(inLedger)
    check(await scrolled(phone) === ledger, `the ledger is at ${await scrolled(phone)}, not ${ledger}`)
    // After recording, the list has to be loaded again.
    await fill(phone, '回原位的一筆'); await send(phone)
    await page.getByRole('dialog').waitFor({ state: 'detached' })
    check(await scrolled(phone) === ledger, 'recording moved the page')
    await back(inList)
    await until('the list is where it was', async () => await scrolled(phone) === list)
    await page.evaluate(() => { window.location.hash = '/settings' })
    await page.getByRole('button', { name: '登出' }).click()
    await signIn(phone, me)
    await inList.waitFor()
    check(await scrolled(phone) === 0, 'still known after signing out')
  },
  async 'without a connection going back leads to where it was left too, and the years stop below the line'(browser) {
    const phone = await iphone(browser), { me, names } = await withManyLedgers('離線原位')
    await keptLedger(phone, names[7], me)
    await openOffline(phone)
    const { page } = phone, inList = page.getByRole('link', { name: names[7] })
    await inList.waitFor()
    const list = await scroll(phone, 400)
    const [line, year] = await page.evaluate(() => [document.querySelector('[data-kept] [role="status"]'), document.querySelector('h2')].map(e => e.getBoundingClientRect()).map(({ top, bottom }) => [top, bottom]))
    check(line[0] === 0 && Math.abs(year[0] - line[1]) <= 1, `the line ends at ${line[1]}, the year is at ${year[0]}`)
    await phone.shot('offline-list-scrolled')
    await openLedger(phone, names[7])
    check(await scrolled(phone) === 0, 'the ledger does not start at the top')
    await phone.swift('left', {})
    await inList.waitFor()
    check(await scrolled(phone) === list, `the list is at ${await scrolled(phone)}, not ${list}`)
  },
  async 'pulled down: read once, what was typed stays, and it stops turning without an answer too'(browser) {
    const phone = await iphone(browser), { page } = phone, name = '往下拉'
    const { id } = await managed(name)
    await until('the bar', () => phone.bar.title !== undefined)
    check(!phone.bar.pull, 'can be pulled while signing in')
    await page.addStyleTag({ content: 'main { padding-bottom: 600px !important }' })
    await signIn(phone)
    await openLedger(phone, name)
    await until('it can be pulled', () => phone.bar.pull)
    await sql(`SELECT set_config('request.jwt.claims', '{"sub":"${PEOPLE.hua.id}"}', false); SELECT create_expense_once(gen_random_uuid(), '${id}', '別處記的', 100, 'TWD', '${PEOPLE.hua.id}', now(), '${JSON.stringify([{ user_id: PEOPLE.hua.id, amount: 100 }])}', NULL);`)
    let reads = 0, go
    phone.onSite = async ({ url }) => { if (url.pathname === `/api/app/trips/${id}`) { reads++; await new Promise(done => { go = done }) } return false }
    const at = await scroll(phone, 60)
    await pull(phone); await pull(phone)
    await until('it is read', () => go)
    await quiet(300)
    check(reads === 1 && phone.turning, `read ${reads} times`)
    go()
    await stops(phone)
    await listed(phone, '別處記的')
    check(await scrolled(phone) === at, 'the page was moved')
    phone.onSite = null
    await fill(phone, '還沒送')
    await until('not under a window', () => phone.bar.pull === false)
    await phone.swift('left', {})
    for (const [path, label] of [['/trips/new', '名稱'], [`/trips/${id}/settings`, '名稱'], ['/settings', '顯示名稱']]) {
      await page.evaluate(to => { window.location.hash = to }, path)
      const field = page.getByRole('textbox', { name: label }).first()
      await field.fill('打到一半')
      await pull(phone); await stops(phone)
      check(await field.inputValue() === '打到一半', `${path}: what was typed is gone`)
    }
    phone.onSite = cut
    await pull(phone); await stops(phone)
    await page.getByText('資料可能不是最新').waitFor()
    phone.onSite = () => new Promise(() => {})
    await pull(phone); await stops(phone)
  },
  async 'pulled down without a connection: tries again, and shows the real ones once it is back'(browser) {
    const phone = await iphone(browser), name = '離線下拉'
    await managed(name)
    const id = await keptLedger(phone, name)
    await openOffline(phone)
    const { page } = phone
    await page.getByText(KEPT).waitFor()
    await pull(phone); await stops(phone)
    await page.getByText(KEPT).waitFor()
    // What does not count any more is not shown by pulling either.
    await openLedger(phone, name)
    phone.files.set(id, JSON.stringify({ ...JSON.parse(phone.files.get(id)), at: Date.now() - 8 * 24 * 60 * 60_000 }))
    await pull(phone); await stops(phone)
    await page.getByText('現在連不上，還沒有載入。').waitFor()
    phone.onSite = null
    await pull(phone); await stops(phone)
    await page.getByRole('button', { name: '記一筆' }).waitFor()
  },
  async 'vibrates once for an expense and once for a repayment, and for nothing else'(browser) {
    const phone = await iphone(browser), { page } = phone, name = '會震動'
    // I owe 300.
    await managed(name, { owner: PEOPLE.mei, other: PEOPLE.hua })
    await signIn(phone)
    await openLedger(phone, name)
    await fill(phone, '記一次'); await send(phone)
    await listed(phone, '記一次')
    await felt(phone, 1)
    await page.getByRole('button', { name: /記一次/ }).first().click()
    await page.getByRole('button', { name: '編輯費用' }).click()
    await page.getByLabel('費用名稱').fill('改一次')
    await page.getByRole('button', { name: '儲存變更' }).click()
    await listed(phone, '改一次')
    await page.getByRole('button', { name: /改一次/ }).first().click()
    page.once('dialog', dialog => dialog.accept())
    await page.getByRole('button', { name: '刪除費用' }).click()
    await until('it is deleted', async () => await rows('改一次') === 0)
    await page.getByRole('button', { name: /改一次/ }).waitFor({ state: 'detached' })
    await felt(phone, 1)
    await page.locator('[data-settlement]').click()
    await repay(phone, '50')
    await page.getByRole('dialog').waitFor({ state: 'detached' })
    await felt(phone, 2)
    await phone.swift('left', {})
    await listed(phone, '火鍋')
    // The iPhone cannot, and nobody is told: it is recorded all the same.
    phone.mayVibrate = false
    await fill(phone, '不震也記到'); await send(phone)
    await listed(phone, '不震也記到')
    await page.getByRole('dialog').waitFor({ state: 'detached' })
    await felt(phone, 3)
    check(await rows('不震也記到') === 1 && phone.errors.length === 0, phone.errors.join() || 'rows')
  },
  async 'vibrates only once it is certain: not without an answer, not when the app asks by itself, once when sent again'(browser) {
    const phone = await iphone(browser), { page } = phone, name = '沒回答的震動'
    await managed(name)
    await signIn(phone)
    await openLedger(phone, name)
    // Sent again by hand
    lose(phone, 'createExpense')
    await fill(phone, '重送一次'); await send(phone)
    await page.getByText(UNSURE).waitFor()
    await felt(phone, 0)
    phone.onSite = null
    await send(phone)
    await listed(phone, '重送一次')
    await felt(phone, 1)
    check(await rows('重送一次') === 1, 'rows')
    // Asked about with the button
    lose(phone, 'createExpense')
    await fill(phone, '按了才知道'); await send(phone)
    await page.getByText(UNSURE).waitFor()
    phone.onSite = null
    await page.getByRole('button', { name: '重新載入' }).click()
    await listed(phone, '按了才知道')
    await felt(phone, 2)
    // Asked about by the app
    lose(phone, 'createExpense')
    await fill(phone, '自己查到'); await send(phone)
    await page.getByText(UNSURE).waitFor()
    await phone.kill()
    phone.onSite = null
    await phone.open()
    await openLedger(phone, name)
    await until('it is known', () => phone.page.evaluate(() => !Object.keys(localStorage).some(key => key.startsWith('sent:'))))
    await felt(phone, 2)
  },
  async 'a repayment that left nothing to pay, without an answer: asked about when the ledger is opened, and there without a connection again'(browser) {
    const phone = await iphone(browser), { page } = phone, name = '付清沒回答'
    const { id } = await managed(name, { owner: PEOPLE.mei, other: PEOPLE.hua })
    await keptLedger(phone, name)
    await page.locator('[data-settlement]').click()
    lose(phone, 'createSettlement')
    await repay(phone)
    await page.getByText(UNSURE).waitFor()
    await phone.kill()
    const asked = { times: 0, sent: 0 }
    phone.onSite = async ({ request }) => { if (isWrite(request, 'wasRecorded')) asked.times++; if (isWrite(request, 'createSettlement')) asked.sent++; return false }
    await phone.open()
    await openLedger(phone, name)
    await until('it is known', () => phone.page.evaluate(() => !Object.keys(localStorage).some(key => key.startsWith('sent:'))))
    // Read again, as it is whenever the app comes back or another page of it is opened
    await phone.page.locator('[data-settlement]').click()
    await until('the settlement', () => phone.bar.title === '結算')
    await until('it is kept', () => phone.files.has(id))
    check(asked.times === 1 && asked.sent === 0, JSON.stringify(asked))
    check(await one(`SELECT count(*) FROM expenses WHERE trip_id = '${id}' AND kind = 'settlement';`) === 1, 'more than one repayment')
    await openOffline(phone)
    await openLedger(phone, name)
    await phone.page.getByText(KEPT).waitFor()
  },
}

// ---------- Run ----------

let server, failures = 0
try {
  const [started, browser] = await Promise.all([start({ host: 'localhost', fresh: true }), webkit.launch()])
  server = started
  const wanted = Object.entries(TESTS).filter(([name]) => !ONLY || new RegExp(ONLY).test(name))
  // The amounts first: the others add expenses.
  const run = async ([name, test]) => {
    try { await test(browser); console.log(`PASS ${name}`) } catch (error) { failures++; console.log(`FAIL ${name}\n     ${error.message}`) }
  }
  if (wanted[0]?.[1] === Object.values(TESTS)[0]) await run(wanted.shift())
  for (let i = 0; i < wanted.length; i += 3) await Promise.all(wanted.slice(i, i + 3).map(run))
  await browser.close()
} catch (error) { failures++; console.error(error) }
stop()
process.exit(failures ? 1 : 0)
