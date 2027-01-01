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
import { AUTH_PORT, PEOPLE, SITE_PORT, openSession, sql, start, stop } from '../trial/server.mjs'

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PAGE = 'http://localhost:3399'
const { ONLY, SHOTS } = process.env
const UNSURE = /不確定有沒有記到/
const check = (condition, message) => { if (!condition) throw new Error(message) }
const rows = title => sql(`SELECT count(*) FROM expenses WHERE title = :'title';`, { title }).then(Number)
async function until(what, test, ms = 8_000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(done => setTimeout(done, 100))) if (await test()) return
  throw new Error(`never: ${what}`)
}

if (!process.env.SKIP_BUILD) execFileSync('npx', ['vite', 'build', '--mode', 'trial', '--logLevel', 'error'], { cwd: APP, env: { ...process.env, TRIAL_HOST: 'localhost' }, stdio: 'inherit' })

// ---------- The Swift half ----------

/** Runs in the page: what Capacitor's bridge gives it, answered by `phone` below. */
function bridge() {
  const methods = ['setBar', 'read', 'write', 'erase', 'phone', 'noticePermission', 'askForNotices', 'registerForNotices', 'unregisterForNotices', 'signInWithGoogle']
  const then = {}
  window.webkit = { messageHandlers: { bridge: { postMessage() {} } } }
  window.fromSwift = (event, value) => then[event]?.(value)
  window.Capacitor = {
    PluginHeaders: [{ name: 'Shell', methods: [...methods.map(name => ({ name, rtype: 'promise' })), { name: 'addListener', rtype: 'callback' }, { name: 'removeListener' }] }],
    nativePromise: (_, method, options) => window.toSwift(method, options ?? {}),
    nativeCallback: (_, method, options, callback) => { if (method === 'addListener') { then[options.eventName] = callback; void window.toSwift('listening', options).then(kept => { if (kept.url) callback(kept) }) } return Promise.resolve('1') },
  }
}

/** One iPhone. Its Keychain and storage outlive the app, as they do there. */
async function iphone(browser, { scheme = 'light' } = {}) {
  const context = await browser.newContext({ viewport: { width: 390, height: 746 }, deviceScaleFactor: 2, colorScheme: scheme, locale: 'zh-TW', timezoneId: 'Asia/Taipei', hasTouch: true, isMobile: true })
  const phone = { keychain: new Map(), bar: {}, permission: 'prompt', registered: false, tapped: null, calls: [], onSite: null, errors: [] }
  // Its own: the server gives a phone to the login that came last.
  const token = randomBytes(32).toString('hex')
  const swift = {
    setBar: bar => { phone.bar = bar },
    read: ({ key }) => phone.keychain.has(key) ? { value: phone.keychain.get(key) } : {},
    write: ({ key, value }) => { phone.keychain.set(key, value) },
    erase: ({ key }) => { phone.keychain.delete(key) },
    phone: () => ({ version: '0.1.0 (1)', environment: 'sandbox', google: false }),
    noticePermission: () => ({ state: phone.permission }),
    askForNotices: () => ({ state: (phone.permission = 'granted') }),
    registerForNotices: () => { phone.registered = true; return { token } },
    unregisterForNotices: () => { phone.registered = false },
    // A tap that started the app is kept until the page listens, and handed over right then.
    listening: ({ eventName }) => { if (eventName !== 'notice') return; const kept = phone.tapped; phone.tapped = null; return kept },
  }
  await context.exposeFunction('toSwift', (method, options) => { phone.calls.push(method); return swift[method](options) ?? {} })
  await context.addInitScript(bridge)
  await context.route(`${PAGE}/**`, route => {
    const file = new URL(route.request().url()).pathname
    return route.fulfill({ path: path.join(APP, 'dist/trial', file === '/' ? 'index.html' : file) })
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
    check((await phone.page.locator('[data-settlement] > button').innerText()).includes('要給你'), 'seen as 張小美')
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
      if (text === 2) await page.addStyleTag({ content: 'html{font-size:200%} .text-xs{font-size:24px!important} .text-\\[15px\\]{font-size:30px!important}' })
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
  async 'the settings: a name, a photo, and its window closes from the bar but not while saving'(browser) {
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

      const picture = { name: 'a.png', mimeType: 'image/png', buffer: await page.screenshot() }
      await page.getByLabel('選擇照片').setInputFiles(picture)
      await until('the window in the bar', () => phone.bar.title === '調整照片' && phone.bar.left === '取消' && !phone.bar.swipe)
      await phone.shot('photo')
      await phone.swift('left', {})
      await page.locator('dialog').waitFor({ state: 'detached' })
      await until('the page in the bar again', () => phone.bar.title === '設定')
      await page.getByLabel('選擇照片').setInputFiles(picture)
      const jpeg = Buffer.from((await page.locator('canvas').evaluate(canvas => canvas.toDataURL('image/jpeg', 0.85))).split(',')[1], 'base64')
      /** Playwright leaves files out of what WebKit sends through a route, so the picture is put in here. */
      const withPhoto = async (request, route, cors) => {
        const body = new FormData()
        for (const [name, value] of Object.entries({ $form: '1', $name: 'uploadAvatar', $args: '[null]' })) body.set(name, value)
        body.set('image', new Blob([jpeg], { type: 'image/jpeg' }), 'avatar.jpg')
        const { authorization } = request.headers()
        const answer = await fetch(request.url(), { method: 'POST', body, headers: { authorization, 'x-write': '1', origin: 'capacitor://localhost' } })
        await route.fulfill({ status: answer.status, headers: cors, json: await answer.json() })
      }
      let go = null, said = ''
      phone.onSite = async ({ request, route, cors }) => { if (!isWrite(request, 'uploadAvatar')) return false; go = () => withPhoto(request, route, cors); return true }
      await page.locator('dialog').getByRole('button', { name: '儲存' }).click()
      await until('the photo is on its way', () => go)
      await phone.swift('left', {})
      await new Promise(done => setTimeout(done, 300))
      check(await page.locator('dialog[open]').count() === 1 && phone.bar.title === '調整照片', 'left while saving')
      await go()
      await until('the photo is saved', async () => await page.locator('dialog').count() === 0 || Promise.reject(new Error(`after saving: ${await page.locator('dialog').innerText()}`)).catch(error => { said = error.message }), 10_000).catch(error => { throw new Error(`${error.message}; ${said}`) })
      await page.getByRole('button', { name: '換照片' }).waitFor()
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
  async 'without a connection from the start: words and a way on, no white page'(browser) {
    const phone = await iphone(browser)
    await signIn(phone)
    await phone.page.getByText('京都五天').waitFor()
    await phone.kill()
    phone.onSite = async ({ route }) => { await route.abort(); return true }
    await phone.open()
    await phone.page.getByText('現在連不上').waitFor()
    phone.onSite = null
    await phone.page.getByRole('main').getByRole('button', { name: '再試一次' }).click()
    await phone.page.getByText('京都五天').waitFor()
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
