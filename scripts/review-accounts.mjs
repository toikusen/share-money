/**
 * Makes the account App Review signs in with, somebody made up who shares a ledger with it, and
 * that ledger. Running it again makes an account that was deleted, sets the passwords anew and finishes
 * a run that stopped halfway. It does not bring back an expense that was deleted, nor undo blocking or
 * reporting, and says nothing about them: after a review, delete both accounts in the app first, which
 * makes everything new. How and when: docs/app-store-review.md.
 *
 *   node scripts/review-accounts.mjs --target <address of Supabase> --reviewer <email> --friend <email> [--real-site <its host>]
 *
 * From the environment, never printed: SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, REVIEW_PASSWORD, FRIEND_PASSWORD.
 * Everything in the ledger is written by the two people themselves, through the same functions as the app.
 */
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const LOCAL = /^(localhost|127\.0\.0\.1|[\w-]+\.local|10(\.\d+){3}|172\.(1[6-9]|2\d|3[01])(\.\d+){2}|192\.168(\.\d+){2})$/
const LEDGER = '宜蘭兩天一夜'

/** Where to, and only there. Anything that is not this Mac or its network has to be named twice. */
export function targetOf(target, realSite) {
  if (!target) throw new Error('--target is missing: nothing is assumed')
  const url = new URL(target)
  if (LOCAL.test(url.hostname)) {
    if (realSite) throw new Error('--real-site with a local address: one of the two is wrong')
    return url.origin
  }
  if (url.protocol !== 'https:') throw new Error('Not a local address, and not https')
  if (realSite !== url.hostname) throw new Error(`${url.hostname} is not on this Mac. If it is meant: --real-site ${url.hostname}`)
  return url.origin
}

/** The same for the same people and thing, so that running it twice records nothing twice */
export function requestId(...parts) {
  const hex = createHash('sha256').update(JSON.stringify(parts)).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/** `fetcher`: for the tests */
export async function makeAccounts({ origin, anon, service, reviewer, friend, fetcher = fetch }) {
  async function ask(path, { method = 'POST', token = anon, body } = {}) {
    const response = await fetcher(`${origin}${path}`, { method, headers: { apikey: token === service ? service : anon, authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
    const text = await response.text()
    const answer = text ? JSON.parse(text) : null
    // Only the code: a message could repeat what was sent
    if (!response.ok) throw new Error(`${method} ${path.split('?')[0]}: ${response.status} ${answer?.error_code ?? answer?.code ?? ''}`)
    return answer
  }

  async function find(email) {
    for (let page = 1; ; page++) {
      const { users } = await ask(`/auth/v1/admin/users?page=${page}&per_page=200`, { method: 'GET', token: service })
      const found = users.find(user => user.email?.toLowerCase() === email.toLowerCase())
      if (found || users.length === 0) return found
    }
  }

  const [a, b] = [reviewer, friend].map(({ email }) => email.trim().toLowerCase())
  if (a === b) throw new Error('--reviewer and --friend are the same address. Nothing was changed.')

  // Both are looked at before either is changed
  const people = [reviewer, friend]
  const known = []
  for (const { email } of people) {
    const user = await find(email)
    if (user && user.app_metadata?.made_for_review !== true) throw new Error('One of the addresses belongs to an account this script did not make. Nothing was changed.')
    known.push(user)
  }
  const logins = []
  for (const [i, { email, password, name }] of people.entries()) {
    const user = known[i]
      ? await ask(`/auth/v1/admin/users/${known[i].id}`, { method: 'PUT', token: service, body: { password } })
      : await ask('/auth/v1/admin/users', { token: service, body: { email, password, email_confirm: true, user_metadata: { name }, app_metadata: { made_for_review: true } } })
    const { access_token } = await ask('/auth/v1/token?grant_type=password', { body: { email, password } })
    logins.push({ id: user.id, token: access_token })
  }

  const [me, other] = logins
  const call = (who, name, body) => ask(`/rest/v1/rpc/${name}`, { token: who.token, body })
  const id = what => requestId(me.id, other.id, what)
  const { trip_id: trip, status } = await call(me, 'create_trip_once', { p_request_id: id('ledger'), p_name: LEDGER, p_exchange_rate: null, p_start_date: null, p_end_date: null, p_foreign_currency: null, p_type: 'travel' })
  if (status === 'gone') throw new Error('The ledger was deleted. Delete both accounts in the app, then run this again.')
  const [{ invite_token }] = await ask(`/rest/v1/trips?id=eq.${trip}&select=invite_token`, { method: 'GET', token: me.token })
  await call(other, 'join_trip', { p_invite_token: invite_token })

  const spend = (who, title, amount, note) => call(who, 'create_expense_once', {
    p_request_id: id(title), p_trip_id: trip, p_title: title, p_amount: amount, p_currency: 'TWD', p_paid_by: who.id,
    // One day for all runs: the same request has to stay the same
    p_paid_at: '2026-12-20T04:00:00Z', p_splits: [me, other].map(p => ({ user_id: p.id, amount: amount / 2 })), p_note: note,
  })
  await spend(other, '礁溪溫泉旅館', 3600, '兩人房，含早餐')
  await spend(other, '三星蔥油餅', 120, '排隊排了半小時')
  await spend(me, '火車票', 436, '來回')
  await call(me, 'record_settlement', { p_request_id: id('repayment'), p_trip_id: trip, p_to_user: other.id, p_amount: 500, p_currency: 'TWD', p_paid_at: '2026-12-21T04:00:00Z' })
  return { remade: known.map(Boolean) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: { target: { type: 'string' }, 'real-site': { type: 'string' }, reviewer: { type: 'string' }, friend: { type: 'string' } } })
    const origin = targetOf(values.target, values['real-site'])
    const { SUPABASE_ANON_KEY: anon, SUPABASE_SERVICE_ROLE_KEY: service, REVIEW_PASSWORD, FRIEND_PASSWORD } = process.env
    const missing = Object.entries({ '--reviewer': values.reviewer, '--friend': values.friend, SUPABASE_ANON_KEY: anon, SUPABASE_SERVICE_ROLE_KEY: service, REVIEW_PASSWORD, FRIEND_PASSWORD }).filter(([, value]) => !value).map(([name]) => name)
    if (missing.length) throw new Error(`Missing: ${missing.join(', ')}`)
    const { remade } = await makeAccounts({ origin, anon, service, reviewer: { email: values.reviewer, password: REVIEW_PASSWORD, name: '林小華' }, friend: { email: values.friend, password: FRIEND_PASSWORD, name: '張小美' } })
    console.log(`Ready: reviewer ${remade[0] ? 'kept, password set' : 'made'}, friend ${remade[1] ? 'kept, password set' : 'made'}, ledger 「${LEDGER}」`)
  } catch (error) { console.error(error.message); process.exit(1) }
}
