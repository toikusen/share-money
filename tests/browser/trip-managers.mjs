/**
 * Browser test for SHARE-MANAGER-1: what the creator, a manager and a plain
 * member see in 「＋ 成員」, the merge from there, and that nothing can be merged
 * while foreign money has no rate.
 *
 *   node tests/browser/trip-managers.mjs
 *
 * Headless, with its own in-memory Supabase, on the same stand-in build as
 * settlement-refresh.mjs: SKIP_BUILD=1 reuses one. `npm run test:browser`
 * builds once and runs both. SHOTS=<existing folder> also saves a screenshot of every step.
 */
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { chromium } from 'playwright-core'
import { countOf, restAnswer } from '../fake-ledger.mjs'
import { endWithMe } from './leave-nothing.mjs'

const APP_PORT = Number(process.env.APP_PORT ?? 3277)
const API_PORT = Number(process.env.API_PORT ?? 54477)
const APP = `http://localhost:${APP_PORT}`
const SHOTS = process.env.SHOTS
const NAMES = { me: '林小華', friend: '張小美', wang: '王大明', dad: '爸爸', aunt: '阿姨' }

function check(condition, message) {
  if (!condition) throw new Error(message)
}

// ---------- In-memory Supabase: the session's email is `${role}-${n}@…` ----------

// manager: the rate has to come back with the merge. norate: cannot be used, see FLOWS
const RATES = { manager: { foreign_currency: 'JPY', exchange_rate: 0.2187 }, norate: { foreign_currency: 'JPY', exchange_rate: 0 } }

const trips = new Map()
const newTrip = () => ({ managers: new Set(), merged: false, calls: [] })

function answer(tripId, table, body) {
  const role = tripId.split('-')[0]
  const trip = trips.get(tripId)
  switch (table) {
    case 'trips':
      return { id: tripId, name: '測試帳本', type: 'travel', created_by: role === 'creator' ? 'me' : 'friend', ...RATES[role] ?? { foreign_currency: null, exchange_rate: null }, invite_token: 'x', start_date: null, end_date: null }
    case 'trip_members':
      return Object.keys(NAMES).filter(id => !(id === 'dad' && trip.merged)).map(id => ({
        trip_id: tripId, user_id: id, joined_at: '2026-01-01T00:00:00Z',
        // olddb: the database from before 0032
        ...(role !== 'olddb' && {
          setting_versions: { manager: trip.calls.length }, is_manager: trip.managers.has(id) || (['manager', 'norate'].includes(role) && id === 'me') }),
        profiles: { id, display_name: NAMES[id], offline_trip_id: id === 'dad' || id === 'aunt' ? tripId : null, deleted_at: null },
      }))
    case 'expenses': {
      const now = id => (trip.merged && id === 'dad' ? 'wang' : id)
      const row = (id, kind, title, paid_by, shares, approval_status) => ({
        id, kind, title, currency: 'TWD', paid_by: now(paid_by), created_by: 'me', note: null, version: 1, amount: Object.values(shares).reduce((a, b) => a + b, 0),
        paid_at: '2026-01-02T00:00:00Z', created_at: '2026-01-02T00:00:00Z', payer: { id: now(paid_by), display_name: NAMES[now(paid_by)] },
        expense_splits: Object.entries(shares).map(([user_id, amount]) => ({ expense_id: id, user_id: now(user_id), amount, approval_status })),
      })
      return [
        row('pay', 'settlement', '還款', 'me', { friend: 100 }, 'pending'),
        // What the preview below is about
        row('e1', 'expense', '晚餐', 'me', trip.merged ? { me: 400, friend: 400, wang: 400 } : { me: 300, friend: 300, dad: 300, wang: 300 }, 'approved'),
        row('s1', 'settlement', '還款', 'me', { dad: 1000 }, 'approved'),
        row('s2', 'settlement', '還款', 'dad', { wang: 500 }, 'approved'),
        row('s3', 'settlement', '還款', 'dad', { wang: 80 }, 'pending'),
        ...(role === 'norate' ? [{ ...row('s4', 'settlement', '還款', 'friend', { me: 1000 }, 'pending'), currency: 'JPY' }] : []),
      ]
    }
    case 'profiles': return { display_name: NAMES.me }
    case 'rpc/trip_member_bindings': return [{ user_id: 'friend', offline_name: '小美（舊）', merged: false, can_undo: true }]
    case 'rpc/save_trip_manager':
      trip.calls.push(body)
      if (body.p_manager) trip.managers.add(body.p_user_id); else trip.managers.delete(body.p_user_id)
      return { status: 'saved', versions: { manager: trip.calls.length } }
    case 'rpc/preview_member_merge':
      return {
        version: 'v', choices: { e1: 'resplit' }, expense_count: 2,
        expenses: [{
          expense_id: 'e1', title: '晚餐', amount: 1200, currency: 'TWD', paid_by: 'me', paid_at: '2026-01-02T00:00:00Z', counted: true, is_equal: true,
          shares: [['me', 300, 400, 300], ['friend', 300, 400, 300], ['dad', 300, 0, 0], ['wang', 300, 400, 600]].map(([user_id, before, resplit, add]) => ({ user_id, before, resplit, add })),
        }],
        settlements: [{ expense_id: 's1', amount: 1000, currency: 'TWD', from_user: 'me', to_user: 'dad', status: 'approved', becomes_self: false, becomes_locked: true },
          { expense_id: 's2', amount: 500, currency: 'TWD', from_user: 'dad', to_user: 'wang', status: 'approved', becomes_self: true, becomes_locked: true },
          { expense_id: 's3', amount: 80, currency: 'TWD', from_user: 'dad', to_user: 'wang', status: 'pending', becomes_self: true, becomes_locked: false }],
      }
    case 'rpc/merge_offline_member':
      trip.calls.push(body); trip.merged = true
      return { offline_name: NAMES.dad, already_done: false }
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
    : restAnswer(url, table => answer(email.split('@')[0], table, raw ? JSON.parse(raw) : {}))
  res.writeHead(200, { 'content-type': 'application/json', ...countOf(result) }).end(JSON.stringify(result))
})

function sessionCookie(tripId) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  const exp = Math.floor(Date.now() / 1000) + 86_400
  const claims = { sub: 'me', exp, aud: 'authenticated', role: 'authenticated', email: `${tripId}@example.com` }
  return 'base64-' + encode({
    access_token: `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(claims)}.c2ln`,
    refresh_token: 'r', expires_in: 86_400, expires_at: exp, token_type: 'bearer', user: { id: 'me' },
  })
}

// ---------- Flows ----------

const SIZES = [{ name: '390', width: 390 }, { name: '320', width: 320 }, { name: '320-text200', width: 320, text: 2 }, { name: '390-text200', width: 390, text: 2 }]

/** All text twice as large, sizes written in px included. */
const doubleText = () => {
  const rules = []
  const walk = list => { for (const r of list) { if (r.style?.fontSize?.endsWith('px')) rules.push(`${r.selectorText}{font-size:${parseFloat(r.style.fontSize) * 2}px!important}`); if (r.cssRules) walk(r.cssRules) } }
  for (const sheet of document.styleSheets) walk(sheet.cssRules)
  const style = document.createElement('style')
  style.textContent = `html{font-size:200%}${rules.join('')}`
  document.head.append(style)
}

/** Runs in the page: how many lines of text are on top in `el`, and those that are one flat colour in the screenshot all the same */
async function undrawnText(el, png) {
  const image = await createImageBitmap(new Blob([Uint8Array.from(atob(png), c => c.charCodeAt(0))]))
  const context = new OffscreenCanvas(image.width, image.height).getContext('2d')
  context.drawImage(image, 0, 0)
  const scale = image.width / innerWidth
  const missing = []
  let seen = 0
  const texts = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  for (let text; (text = texts.nextNode());) {
    if (!text.data.trim() || text.parentElement.closest('.sr-only')) continue
    const range = document.createRange()
    range.selectNodeContents(text)
    for (const r of range.getClientRects()) {
      if (r.width < 4 || r.height < 4) continue
      const onTop = [[r.left + 1, r.top + 1], [r.right - 1, r.bottom - 1]].every(([x, y]) => text.parentElement.contains(document.elementFromPoint(x, y)))
      if (!onTop) continue // scrolled away, cut off, or under something else
      seen++
      const { data } = context.getImageData(Math.round(r.left * scale), Math.round(r.top * scale), Math.round(r.width * scale), Math.round(r.height * scale))
      if (!data.some((value, i) => value !== data[i % 4])) missing.push(text.data.trim())
    }
  }
  return { seen, missing }
}

async function openTrip(browser, tripId, size) {
  trips.set(tripId, newTrip())
  const context = await browser.newContext({ viewport: { width: size.width, height: 844 }, serviceWorkers: 'block' })
  await context.addCookies([{ name: 'sb-localhost-auth-token', value: sessionCookie(tripId), domain: 'localhost', path: '/' }])
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  await page.goto(`${APP}/trips/${tripId}`, { timeout: 60_000 })  // the first one starts the server up
  await page.waitForLoadState('networkidle')
  const enlarge = async () => { if (size.text) await page.evaluate(doubleText) }
  await enlarge()
  let n = 0
  const step = async (name, box) => {
    // nothing in the open menu or dialog may stick out sideways
    const over = await box.evaluate(el => {
      const wide = [...el.querySelectorAll('*'), el].filter(x => !x.closest('.sr-only') && x.getClientRects().length)
        .map(x => x.getBoundingClientRect()).filter(r => r.left < -0.5 || r.right > innerWidth + 0.5)
      return wide.length
    })
    check(over === 0, `${name}: ${over} elements stick out of the screen`)
    // Right after a scroll the browser may not have drawn the new part yet. Give it
    // two seconds; text that is still missing by then really is missing.
    let png, seen, missing
    for (const end = Date.now() + 2000; ;) {
      await page.evaluate(async () => { for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame) })
      png = await page.screenshot()
      ;({ seen, missing } = await box.evaluate(undrawnText, png.toString('base64')))
      if ((seen && !missing.length) || Date.now() > end) break
    }
    check(seen > 0, `${name}: not one line of text is on top, something covers all of it`)
    check(!missing.length, `${name}: not drawn: ${missing.join(' / ')}`)
    if (SHOTS) await writeFile(path.join(SHOTS, `${tripId}-${++n}-${name}.png`), png)
  }
  const menu = page.getByRole('menu')
  const openMenu = async () => { await page.getByRole('button', { name: '＋ 成員' }).click(); await menu.waitFor() }
  /** 「5 人含 2 位臨時成員」: everybody by name, 臨時成員 and bound ones open their card */
  const openMembers = async () => { await page.getByRole('button', { name: /^\d+ 人/ }).click(); await page.getByRole('dialog').getByRole('heading', { name: /^成員/ }).waitFor() }
  return { page, step, enlarge, menu, openMenu, openMembers, dialog: page.getByRole('dialog'), trip: trips.get(tripId) }
}

/** What the balance page asks for after the merge, in a page of its own */
async function balanceNow(page) {
  const other = await page.context().newPage()
  await other.goto(`${page.url()}/balance`)
  const balance = (await other.locator('main:not([aria-busy])').innerText()).replace(/\s+/g, '')
  await other.close()
  return { asked: ['NT$1,400', 'NT$400'], balance }
}

const items = async menu => (await menu.getByRole('menuitem').locator('span:first-child').allInnerTexts()).join(' ')

async function toPreview({ step, menu, dialog }) {
  await menu.getByRole('menuitem', { name: /合併重複成員/ }).click()
  await dialog.getByRole('heading', { name: '要合併哪一位臨時成員？' }).waitFor()
  await step('pick-guest', dialog)
  await dialog.getByRole('button', { name: '爸爸' }).click()
  await dialog.getByRole('heading', { name: '「爸爸」是下面哪一位？' }).waitFor()
  await dialog.getByRole('radio', { name: /王大明/ }).check()
  await step('pick-account', dialog)
  await dialog.getByRole('button', { name: '下一步，看金額怎麼變' }).click()
  await dialog.getByText('你還給王大明').waitFor()
}

async function merge(t) {
  const { page, step, openMembers, dialog, trip } = t
  await toPreview(t)
  // What the balance page asks for: before, and in this very ledger once it is merged
  const money = (await dialog.getByRole('region', { name: '誰的錢會變' }).innerText()).replace(/\s+/g, '')
  for (const line of ['王大明原本要付NT$800', '之後要付NT$1,400', '「爸爸」原本要付NT$800', '你原本要收NT$1,900', '張小美原本要付NT$300', '其他1人不變。']) check(money.includes(line), `${line} is not in ${money}`)
  await step('preview', dialog)
  await dialog.getByRole('heading', { name: '誰的錢會變' }).evaluate(el => el.scrollIntoView())
  await step('preview-money', dialog)
  await dialog.getByText('你還給王大明').scrollIntoViewIfNeeded()
  await step('preview-repayments', dialog)
  await dialog.getByText('「爸爸」還給王大明').last().scrollIntoViewIfNeeded()
  check(await dialog.getByText('「爸爸」還給王大明').count() === 2 && await dialog.getByText('王大明還給王大明').count() === 0, 'a repayment between the two names both')
  await step('preview-self-repayments', dialog)
  const sent = page.waitForRequest(r => r.url().endsWith('/api/write') && !!r.postData()?.includes('mergeOfflineMember'))
  await dialog.getByRole('button', { name: /把「爸爸」合併到/ }).click()
  const args = JSON.parse((await sent).postData().match(/name="\$args"\r\n\r\n(.*)\r\n/)[1])
  const { exchange_rate: rate } = RATES[page.url().match(/trips\/(\w+)-/)[1]] ?? { exchange_rate: null }
  check(args.length === 6 && args[5] === rate, `the rate of the preview is not sent: ${JSON.stringify(args)}`)
  await dialog.getByRole('heading', { name: '合併好了' }).waitFor()
  await step('done', dialog)
  check(trip.calls.at(-1).p_offline_id === 'dad' && trip.calls.at(-1).p_user_id === 'wang', 'merged someone else')
  await dialog.getByRole('button', { name: '知道了' }).click()
  await page.getByRole('button', { name: '4 人含 1 位臨時成員' }).waitFor()
  const { asked, balance } = await balanceNow(page)
  check(asked.every(line => balance.includes(line)), `the balance page says otherwise: ${balance}`)
  await openMembers(); await step('members', dialog)
  check(await dialog.getByText('爸爸').count() === 0, 'merged away')
  await dialog.getByRole('button', { name: '關閉' }).click()
}

const FLOWS = {
  async creator(t) {
    await t.openMenu(); await t.step('menu', t.menu)
    await t.menu.getByRole('menuitem').last().scrollIntoViewIfNeeded(); await t.step('menu-end', t.menu)
    check(await items(t.menu) === '複製邀請連結 新增臨時成員 合併重複成員 設定管理者', await items(t.menu))
    await t.page.mouse.click(5, 400)
    await t.page.getByRole('button', { name: '設定', exact: true }).click()
    check(await t.dialog.getByRole('button', { name: '刪除帳本' }).count() === 1, 'the creator can delete the trip')
    await t.step('settings', t.dialog)
    await t.dialog.getByRole('button', { name: '關閉' }).click()
    await t.openMenu()
    await t.menu.getByRole('menuitem', { name: /設定管理者/ }).click()
    const sw = t.dialog.getByRole('switch', { name: /王大明/ })
    check(await t.dialog.getByRole('switch').count() === 2, 'only accounts other than the creator')
    await t.step('managers', t.dialog)
    await sw.click()
    await t.dialog.getByRole('switch', { name: /王大明/, checked: true }).waitFor()
    check(t.trip.managers.has('wang'), 'saved')
    await t.step('managers-on', t.dialog)
    await sw.click()
    await t.dialog.getByRole('switch', { name: /王大明/, checked: false }).waitFor()
    await t.dialog.getByRole('button', { name: '完成' }).click()
    await t.openMenu(); await merge(t)
  },
  async manager(t) {
    await t.openMenu(); await t.step('menu', t.menu)
    await t.menu.getByRole('menuitem').last().scrollIntoViewIfNeeded(); await t.step('menu-end', t.menu)
    check(await items(t.menu) === '複製邀請連結 新增臨時成員 合併重複成員', await items(t.menu))
    await merge(t)
    await t.page.getByRole('button', { name: '設定', exact: true }).click()
    check(await t.dialog.getByRole('button', { name: /刪除帳本|設定管理者|儲存/ }).count() === 0, 'a manager cannot delete the trip')
    await t.dialog.getByRole('button', { name: '關閉' }).click()
    await t.openMembers()
    // someone with a repayment to confirm: the reason instead of the button
    await t.page.getByRole('button', { name: /張小美（綁定自/ }).click()
    await t.dialog.getByText('請等他確認，或請帳本建立者解除').waitFor()
    check(await t.dialog.getByRole('button', { name: '解除綁定' }).count() === 0, 'no button that would be refused')
    await t.step('release-blocked', t.dialog)
    await t.dialog.getByRole('button', { name: '關閉' }).click()
    // the way in through the face is still there
    await t.openMembers()
    await t.page.getByRole('button', { name: '阿姨（臨時成員）' }).click()
    await t.dialog.getByRole('button', { name: '這位已經用自己的帳號加入了' }).waitFor()
    check(await t.dialog.getByRole('button', { name: '產生專屬綁定連結' }).count() === 1, 'claim link')
  },
  // Foreign money that waits, and a rate that cannot be used
  async norate(t) {
    await t.openMenu(); await toPreview(t)
    const money = (await t.dialog.getByRole('region', { name: '誰的錢會變' }).innerText()).replace(/\s+/g, '')
    for (const line of ['匯率沒有填好', '收到的¥1,000等確認']) check(money.includes(line), `${line} is not in ${money}`)
    await t.dialog.getByRole('heading', { name: '誰的錢會變' }).evaluate(el => el.scrollIntoView())
    await t.step('norate-money', t.dialog)
    const button = t.dialog.getByRole('button', { name: /把「爸爸」合併到/ })
    await button.scrollIntoViewIfNeeded()
    check(await button.isDisabled(), 'merges without a rate')
    await t.dialog.getByText('所以現在不能合併').waitFor()
    await t.step('norate-blocked', t.dialog)
    await t.page.goto(`${t.page.url()}/balance`)
    const main = t.page.locator('main:not([aria-busy])')
    await main.getByRole('heading', { name: '全員流向' }).waitFor()
    await t.enlarge()
    const balance = (await main.innerText()).replace(/\s+/g, '')
    check(balance.includes('匯率沒有填好') && balance.includes('¥1,000') && !balance.includes('NT$1,000'), `the balance page: ${balance}`)
    await t.step('norate-balance', main)
    // My own card, where what waits is the large amount
    await main.getByText('對方已登記付款').first().scrollIntoViewIfNeeded()
    await t.step('norate-card', main)
    await main.getByRole('heading', { name: '全員流向' }).evaluate(el => el.scrollIntoView())
    await t.step('norate-flow', main)
    await t.page.goBack()
    await t.page.getByText('（¥1,000）').first().waitFor()
    await t.enlarge()
    await t.step('norate-ledger', t.page.locator('main:not([aria-busy])'))
  },
  async plain(t) {
    await t.openMenu(); await t.step('menu', t.menu)
    await t.menu.getByRole('menuitem').last().scrollIntoViewIfNeeded(); await t.step('menu-end', t.menu)
    check(await items(t.menu) === '複製邀請連結 新增臨時成員 合併重複成員', await items(t.menu))
    await t.menu.getByRole('menuitem', { name: /合併重複成員/ }).click()
    await t.dialog.getByText('請帳本建立者（張小美）或管理者處理').waitFor()
    await t.step('ask', t.dialog)
    await t.dialog.getByRole('button', { name: '知道了' }).click()
    await t.openMembers()
    await t.page.getByRole('button', { name: '爸爸（臨時成員）' }).click()
    await t.dialog.getByText('請帳本建立者（張小美）或管理者處理').waitFor()
    check(await t.dialog.getByRole('button', { name: /專屬綁定連結|自己的帳號/ }).count() === 0, 'nothing they may not do')
  },
  async olddb(t) {
    await t.openMenu()
    await t.menu.getByRole('menuitem', { name: /合併重複成員/ }).click()
    await t.dialog.getByText('請帳本建立者（張小美）或管理者處理').waitFor()
  },
}

// ---------- Run ----------

const env = { ...process.env, NEXT_PUBLIC_SUPABASE_URL: `http://localhost:${API_PORT}`, NEXT_PUBLIC_SUPABASE_ANON_KEY: 'stand-in', NEXT_PUBLIC_SITE_URL: APP, SUPABASE_SERVICE_ROLE_KEY: '', NEXT_PUBLIC_ADSENSE_CLIENT: '', NEXT_TELEMETRY_DISABLED: '1' }
if (!process.env.SKIP_BUILD) {
  const build = spawnSync(process.execPath, ['node_modules/next/dist/bin/next', 'build'], { env, encoding: 'utf8' })
  if (build.status !== 0) { console.error(build.stdout, build.stderr); process.exit(1) }
}
let failures = 0
let app
let browser
try {
  api.listen(API_PORT, 'localhost')
  await once(api, 'listening')
  app = endWithMe(spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-p', String(APP_PORT)], { env, stdio: ['ignore', 'pipe', 'ignore'] }))
  const exited = once(app, 'exit').then(() => { throw new Error('next start exited; is the port in use?') })
  const ready = (async () => { for await (const chunk of app.stdout) if (String(chunk).includes('Ready')) return })()
  await Promise.race([ready, exited])
  exited.catch(() => {})
  app.stdout.resume()
  browser = await chromium.launch({ headless: true })
  await Promise.all(Object.entries(FLOWS).map(async ([role, flow]) => {
    for (const size of SIZES) {
      try {
        const t = await openTrip(browser, `${role}-${size.name}`, size)
        await flow(t)
        await t.page.context().close()
        console.log(`PASS ${role} ${size.name}`)
      } catch (error) {
        failures++
        console.log(`FAIL ${role} ${size.name}\n     ${error.message.split('\n').slice(0, 4).join(' | ')}`)
      }
    }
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
