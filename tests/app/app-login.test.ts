import { beforeEach, describe, expect, it, vi } from 'vitest'

// The real Supabase clients on a stand-in network, with a cookie of 甲 on every request.
const { cookies, sendPush, notices } = vi.hoisted(() => ({ cookies: vi.fn(), sendPush: vi.fn(), notices: vi.fn() }))
vi.mock('next/headers', () => ({ cookies, headers: async () => new Headers({ host: 'localhost:3000' }) }))
vi.mock('next/server', () => ({ after: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/push', () => ({ sendPushToUsers: sendPush, sendNotices: notices }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))

import { ledgerRow } from '../fake-ledger.mjs'
import * as write from '@/app/api/write/route'
import * as photo from '@/app/avatars/[userId]/[version]/route'
import * as trips from '@/app/api/app/trips/route'
import * as ledger from '@/app/api/app/trips/[id]/route'
import * as activity from '@/app/api/app/trips/[id]/activity/route'
import * as members from '@/app/api/app/trips/[id]/members/route'
import * as tripSettings from '@/app/api/app/trips/[id]/settings/route'
import * as review from '@/app/api/app/review/route'
import * as newTrip from '@/app/api/app/trips/new/route'
import * as join from '@/app/api/app/join/[token]/route'
import * as claim from '@/app/api/app/claim/[token]/route'
import * as settings from '@/app/api/app/settings/route'
import { createAdminClient } from '@/lib/supabase/admin'
import { buildSettlementView } from '@/lib/utils/settlement-view'

const APP = 'capacitor://localhost'
const TRIP = 'c0000000-0000-4000-8000-000000000001'
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
const tokenOf = (sub: string) => `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ sub, exp: Math.floor(Date.now() / 1000) + 3600, email: `${sub}@example.com` })}.c2ln`
const A = tokenOf('user-a')
const B = tokenOf('user-b')
const people = new Map([[A, 'user-a'], [B, 'user-b']])

type Call = { path: string; who: string | undefined; body: Record<string, unknown> }
let calls: Call[] = []
let auth: (who: string | undefined) => Response | Promise<Response>
let tables: Record<string, unknown[]>
let total: Record<string, number>
let recorded: Map<unknown, string>
/** What the database answers to save_device_token and forget_device_token */
let devices: () => Response
/** Any other function of the database, by name */
let rpc: Record<string, (who: string | undefined, body: Record<string, unknown>) => Response>

const json = (value: unknown, status = 200, headers = {}) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } })
const toDatabase = () => calls.filter(c => c.path.startsWith('/rest/'))

async function network(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input as string, init)
  const { pathname, searchParams } = new URL(request.url)
  const who = people.get(request.headers.get('authorization')?.replace('Bearer ', '') ?? '')
  const raw = await request.text()
  const body = raw ? JSON.parse(raw) : {}
  calls.push({ path: pathname, who, body })
  if (pathname === '/auth/v1/user') return auth(who)
  const name = pathname.replace('/rest/v1/', '')
  if (name === 'rpc/create_expense_once') {
    const before = recorded.get(body.p_request_id)
    recorded.set(body.p_request_id, JSON.stringify(body))
    return json(before === undefined ? 'created' : before === JSON.stringify(body) ? 'already_done' : 'changed')
  }
  // The one who did it, and the names in it, as they were asked for
  if (name === 'activity_logs' && searchParams.has('actor_id')) return json((who === 'user-b' ? tables[name] ?? [] : []).filter(log => {
    const { actor_id, details, trips: { name: trip }, created_at } = log as { actor_id: string; details: { offline_name: string }; trips: { name: string }; created_at: string }
    const fits = (column: string, value: string) => !searchParams.has(column) || searchParams.get(column) === `eq.${value}`
    return fits('actor_id', actor_id) && fits('details->>offline_name', details.offline_name) && fits('trips.name', trip)
      && created_at >= (searchParams.get('created_at')?.replace('gte.', '') ?? '')
  }))
  if (name.endsWith('_device_token')) return devices()
  if (name === 'rpc/get_avatar_image') return json(who ? [{ mime: 'image/png', image: 'AAEC' }] : [])
  if (rpc[name.replace('rpc/', '')]) return rpc[name.replace('rpc/', '')](who, body)
  if (name.startsWith('rpc/')) return json([])
  if (name !== 'trips') {
    // Row security: only 乙 is in the ledger
    const rows = who === 'user-b' ? tables[name] ?? [] : []
    selects.push(searchParams.get('select') ?? '')
    return json(rows, 200, { 'content-range': `${rows.length ? `0-${rows.length - 1}` : '*'}/${total[name] ?? rows.length}` })
  }
  selects.push(searchParams.get('select') ?? '')
  // Found by its invite link: only 乙 is in it
  if (searchParams.has('invite_token')) return json(who === 'user-b' ? [{ id: TRIP }] : [])
  if (searchParams.get('select') === 'id,name') return json(who === 'user-b' ? tables.trips.map(trip => ({ id: (trip as { id: string }).id, name: (trip as { name: string }).name })) : [])
  // Row security: only 乙 is in the ledger
  const rows = who !== 'user-b' ? [] : tables.trips.map(trip => searchParams.has('id')
    ? { ...ledgerRow(searchParams, { trip, members: tables.members, expenses: tables.expenses }), ...Object.fromEntries(Object.entries(total).map(([list, count]) => [`${list}_count`, [{ count }]])) }
    : { ...trip as object, mine: [{ user_id: who }], members: [{ count: tables.members.length }] })
  return json(rows, 200, { 'content-range': `${rows.length ? `0-${rows.length - 1}` : '*'}/${total.trips ?? rows.length}` })
}
let selects: string[] = []

const person = (id: string) => ({ user_id: id, profiles: { id, display_name: id, created_at: '2026-01-01', offline_trip_id: null, deleted_at: null } })
const spent = (id: string, by: string, amount: number, currency: string, shares: Record<string, number>, kind = 'expense') => ({
  id, title: id, amount, currency, paid_by: by, created_by: by, paid_at: `2026-01-0${id.length}T00:00:00Z`, created_at: `2026-01-0${id.length}T00:00:00Z`, note: null, kind, version: 1, payer: null,
  expense_splits: Object.entries(shares).map(([user_id, share]) => ({ expense_id: id, user_id, amount: share, approval_status: 'approved' })),
})

beforeEach(() => {
  calls = []; selects = []; total = {}; recorded = new Map(); rpc = {}; devices = () => new Response(null, { status: 204 })
  sendPush.mockReset(); notices.mockReset()
  auth = who => who ? json({ id: who, aud: 'authenticated', email: `${who}@example.com`, identities: [] }) : json({ code: 403, error_code: 'bad_jwt', msg: 'invalid JWT' }, 403)
  tables = {
    trips: [{ id: TRIP, name: '東京', type: 'travel', created_by: 'user-b', created_at: '2026-01-01', start_date: null, end_date: null, foreign_currency: 'JPY', exchange_rate: 0.2134 }],
    members: ['user-b', 'user-c', 'user-d'].map(person),
    // foreign, does not divide, and partly paid back
    expenses: [
      spent('x', 'user-b', 1000, 'JPY', { 'user-b': 334, 'user-c': 333, 'user-d': 333 }),
      spent('xx', 'user-c', 100, 'TWD', { 'user-b': 33.34, 'user-c': 33.33, 'user-d': 33.33 }),
      spent('xxx', 'user-d', 50, 'TWD', { 'user-b': 50 }, 'settlement'),
    ],
  }
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://localhost:54321')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon')
  vi.stubGlobal('fetch', network)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const session = { access_token: A, refresh_token: 'r', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer', user: { id: 'user-a' } }
  cookies.mockReset().mockResolvedValue({ getAll: () => [{ name: 'sb-localhost-auth-token', value: `base64-${encode(session)}` }], set: () => {} })
})

const expense = (userId: string) => ({ requestId: 'r1', userId, tripId: TRIP, title: '拉麵', amount: 10, currency: 'TWD', paidBy: userId, paidAt: '2026-01-01T00:00:00Z', splits: [{ user_id: 'user-c', amount: 10 }] })
function post(name: string, args: unknown[], headers: Record<string, string>) {
  const body = new FormData()
  body.set('$name', name)
  body.set('$args', JSON.stringify(args))
  return write.POST(new Request('http://localhost:3000/api/write', { method: 'POST', body, headers: { 'x-write': '1', ...headers } }))
}
const get = (headers: Record<string, string>) => new Request('http://localhost:3000/x', { headers })
const readTrips = (headers: Record<string, string>) => trips.GET(get(headers))
const readLedger = (headers: Record<string, string>, id = TRIP) => ledger.GET(get(headers), { params: Promise.resolve({ id }) })
const readPhoto = (headers: Record<string, string>) => photo.GET(get(headers), { params: Promise.resolve({ userId: TRIP, version: TRIP }) })
const bearer = (token: string) => ({ authorization: `Bearer ${token}` })
const result = async (response: Response) => (await response.json()).result

describe('a cookie of 甲 and a token of 乙', () => {
  it('writes as 乙, asking Auth and the database with the same token, also after the answer', async () => {
    expect(await result(await post('createExpense', [expense('user-b')], bearer(B)))).toEqual({ success: true })
    await vi.waitFor(() => expect(sendPush).toHaveBeenCalled())
    expect(toDatabase().map(c => c.path)).toEqual(['/rest/v1/rpc/create_expense_once', '/rest/v1/profiles'])
    expect(new Set(calls.map(c => c.who))).toEqual(new Set(['user-b']))
    expect(cookies).not.toHaveBeenCalled()
  })
  it('refuses a form that 甲 filled in', async () => {
    expect(await result(await post('createExpense', [expense('user-a')], bearer(B)))).toEqual({ error: expect.stringContaining('帳號換了') })
    expect(toDatabase()).toEqual([])
  })
  it('reads as 乙', async () => {
    expect((await result(await readTrips(bearer(B)))).me).toBe('user-b')
    expect((await result(await readLedger(bearer(B)))).me).toBe('user-b')
    expect((await readPhoto(bearer(B))).status).toBe(404)
    expect(calls.map(c => c.path).join()).not.toMatch(/avatar/)
    expect(new Set(calls.map(c => c.who))).toEqual(new Set(['user-b']))
    expect(cookies).not.toHaveBeenCalled()
  })
  it('keeps two people apart who ask at the same time', async () => {
    const [a, b] = await Promise.all([readTrips(bearer(A)), readTrips(bearer(B))])
    expect([(await result(a)).me, (await result(b)).me]).toEqual(['user-a', 'user-b'])
  })
})

describe('a good cookie and a token that does not count', () => {
  const never = () => json({ code: 500, msg: 'x' }, 500)
  const cases: [string, string, number, (typeof auth)?][] = [
    ['unknown', `Bearer ${tokenOf('nobody')}`, 401],
    ['expired', `Bearer ${B}`, 401, () => json({ code: 403, error_code: 'bad_jwt', msg: 'token is expired' }, 403)],
    ['login ended', `Bearer ${B}`, 401, () => json({ code: 403, error_code: 'session_not_found', msg: 'x' }, 403)],
    ['empty', '', 401], ['no token', 'Bearer', 401], ['not a token', 'Bearer x', 401],
    ['another scheme', `Basic ${B}`, 401], ['two of them', `Bearer ${B}, Bearer ${B}`, 401],
    ['Auth is broken', `Bearer ${B}`, 503, never],
    ['Auth is busy', `Bearer ${B}`, 503, () => json({ code: 429, msg: 'x' }, 429)],
    ['no connection to Auth', `Bearer ${B}`, 503, () => { throw new TypeError('fetch failed') }],
    ['Auth answers nonsense', `Bearer ${B}`, 503, () => json({})],
  ]
  it.each(cases)('%s: refused everywhere, nothing is written, no cookie is read', async (_, authorization, status, answer) => {
    if (answer) auth = answer
    const access = status === 401 ? 'login' : 'unknown'
    for (const reply of [await readTrips({ authorization }), await readLedger({ authorization }), await readPhoto({ authorization })]) {
      expect(reply.status).toBe(status)
      expect(await result(reply)).toEqual({ error: expect.any(String), access })
    }
    // A write answers 200 like the website: anything else would read as "may have been saved".
    const edit = { ...expense('user-a'), version: 1, earlier: [], expenseId: 'e1' }
    for (const [name, args] of [['createExpense', [expense('user-a')]], ['updateExpense', [edit]], ['deleteExpense', ['e1', TRIP, 1]], ['wasRecorded', ['r1']], ['signOut', []]] as const) {
      const reply = await post(name, [...args], { authorization })
      expect(reply.status).toBe(200)
      expect(await result(reply)).toEqual({ error: expect.stringContaining('沒有存'), access })
    }
    expect(toDatabase()).toEqual([])
    expect(cookies).not.toHaveBeenCalled()
  })
  it('Auth never answers: refused before the app stops waiting, and nothing is written later', async () => {
    vi.useFakeTimers()
    try {
      let answerLate: (response: Response) => void = () => {}
      auth = () => new Promise(resolve => { answerLate = resolve })
      const reply = post('createExpense', [expense('user-b')], bearer(B))
      await vi.advanceTimersByTimeAsync(10_000)
      expect(await result(await reply)).toMatchObject({ access: 'unknown' })
      answerLate(json({ id: 'user-b' }))
      await vi.advanceTimersByTimeAsync(60_000)
      expect(toDatabase()).toEqual([])
    } finally { vi.useRealTimers() }
  })
})

describe('without a token', () => {
  it('the website writes with its cookie as before, and gets no header for the app', async () => {
    const reply = await post('createExpense', [expense('user-a')], { 'sec-fetch-site': 'same-origin', origin: 'http://localhost:3000' })
    expect(Object.fromEntries(reply.headers)).toEqual({ 'cache-control': 'no-store', 'content-type': 'application/json' })
    expect(await result(reply)).toEqual({ success: true })
    expect(calls.every(c => c.who === 'user-a')).toBe(true)
  })
  it('the app gets nothing with a cookie alone', async () => {
    // An empty Authorization header arrives as none on Workers.
    for (const site of ['same-site', 'cross-site']) expect(await result(await post('createExpense', [expense('user-a')], { origin: APP, 'sec-fetch-site': site }))).toMatchObject({ access: 'login' })
    expect((await readPhoto({ origin: APP })).status).toBe(401)
    expect((await post('createExpense', [expense('user-a')], { origin: 'https://evil.com', 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    expect((await readTrips({})).status).toBe(401)
    expect((await readLedger({})).status).toBe(401)
    expect(cookies).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })
})

describe('the phone that notices go to', () => {
  const token = 'Ab'.repeat(32)
  const phone = { token, environment: 'sandbox', appVersion: '1.0 (3)' }
  const refusal = (message: string, code = 'P0001', status = 400) => () => json({ message, code }, status)

  it('is saved and removed as the owner of the token, not of the cookie', async () => {
    expect(await result(await post('saveDevice', [phone], bearer(B)))).toEqual({ success: true })
    expect(await result(await post('forgetDevice', [token], bearer(B)))).toEqual({ success: true })
    expect(toDatabase()).toEqual([
      { path: '/rest/v1/rpc/save_device_token', who: 'user-b', body: { p_token: token, p_environment: 'sandbox', p_app_version: '1.0 (3)' } },
      { path: '/rest/v1/rpc/forget_device_token', who: 'user-b', body: { p_token: token } },
    ])
  })
  it('is nothing for the website', async () => {
    for (const [name, arg] of [['saveDevice', phone], ['forgetDevice', token]] as const) expect(await result(await post(name, [arg], {}))).toEqual({ error: expect.stringContaining('只有 App') })
    expect(toDatabase()).toEqual([])
  })
  it.each([
    [undefined], [null], [{}], [{ ...phone, token: '' }], [{ ...phone, token: 'xyz' }], [{ ...phone, token: 'a'.repeat(33) }], [{ ...phone, token: 7 }],
    [{ ...phone, environment: 'test' }], [{ ...phone, environment: undefined }], [{ ...phone, appVersion: undefined }], [{ ...phone, appVersion: '<b>' }], [{ ...phone, appVersion: 'x'.repeat(41) }],
  ])('is not saved from %j', async bad => {
    expect(await result(await post('saveDevice', [bad], bearer(B)))).toEqual({ error: expect.any(String), final: true })
    expect(toDatabase()).toEqual([])
  })
  it('says what went wrong, and never that it worked', async () => {
    devices = refusal('SIGNED_OUT')
    expect(await result(await post('saveDevice', [phone], bearer(B)))).toMatchObject({ access: 'login' })
    devices = refusal('NEWER_LOGIN')
    expect(await result(await post('saveDevice', [phone], bearer(B)))).toEqual({ error: expect.stringContaining('重新登入過'), final: true })
    // 0037 is missing
    devices = refusal('Could not find the function', 'PGRST202', 404)
    for (const [name, arg] of [['saveDevice', phone], ['forgetDevice', token]] as const) expect(await result(await post(name, [arg], bearer(B)))).toEqual({ error: expect.stringContaining('請稍後再試') })
    devices = () => new Response('busy', { status: 503 })
    for (const [name, arg] of [['saveDevice', phone], ['forgetDevice', token]] as const) expect(await result(await post(name, [arg], bearer(B)))).toMatchObject({ unsure: true })
    expect(await result(await post('forgetDevice', [''], bearer(B)))).toEqual({ error: expect.any(String) })
  })
})

describe('which writes the app may ask for', () => {
  const open = ['createExpense', 'updateExpense', 'deleteExpense', 'wasRecorded', 'saveDevice', 'forgetDevice', 'createSettlement', 'confirmSettlement', 'rejectSettlement', 'createTrip', 'joinTrip', 'claimMember',
    'updateDisplayName', 'deleteAccount', 'saveAppleGrant', 'addOfflineMember', 'renameOfflineMember', 'removeOfflineMember', 'createMemberClaim',
    'previewMemberMerge', 'mergeOfflineMember', 'unbindMember', 'setTripManager', 'updateTripInfo', 'updateExchangeRate', 'updateTripCurrency', 'deleteTrip', 'sendReport']
  const refused = ['upsertPaymentAccount', 'deletePaymentAccount', 'signOut', 'switchAvatar', 'uploadAvatar']
  it('counts all 33', () => expect(open.length + refused.length).toBe(33))
  it.each(refused)('%s: refused, and says so', async name => {
    const reply = await post(name, [], bearer(B))
    expect(reply.status).toBe(200)
    expect(await result(reply)).toEqual({ error: expect.stringContaining('沒有變更') })
    expect(toDatabase()).toEqual([])
  })
  it('wasRecorded, updateExpense and deleteExpense reach the database as 乙', async () => {
    await post('wasRecorded', ['r1'], bearer(B))
    await post('updateExpense', [{ ...expense('user-b'), version: 1, earlier: [], expenseId: 'e1' }], bearer(B))
    await post('deleteExpense', ['e1', TRIP, 1], bearer(B))
    expect(toDatabase().map(c => [c.path.split('/').at(-1), c.who])).toEqual([['write_request_recorded', 'user-b'], ['save_expense', 'user-b'], ['drop_expense', 'user-b']])
  })
  it('needs x-write as well, and an unknown name stays unknown', async () => {
    expect((await post('createExpense', [expense('user-b')], { ...bearer(B), 'x-write': '' })).status).toBe(403)
    expect((await post('constructor', [], bearer(B))).status).toBe(404)
  })
  it('the same expense sent again is one expense and one notice', async () => {
    for (let i = 0; i < 2; i++) expect(await result(await post('createExpense', [expense('user-b')], bearer(B)))).toEqual({ success: true })
    await vi.waitFor(() => expect(sendPush).toHaveBeenCalled())
    expect(recorded.size).toBe(1)
    expect(sendPush).toHaveBeenCalledTimes(1)
  })
  it('a request that cannot be read is no failure anybody may rely on', async () => {
    const reply = await write.POST(new Request('http://localhost:3000/api/write', { method: 'POST', body: 'x', headers: { 'x-write': '1', origin: APP, ...bearer(B) } }))
    expect([reply.status, reply.headers.get('access-control-allow-origin')]).toEqual([500, APP])
    expect(await result(reply)).toMatchObject({ unsure: true })
  })
})

describe('other origins', () => {
  const routes = [['write', write.OPTIONS, 'POST', 'authorization, x-write'], ['trips', trips.OPTIONS, 'GET', 'authorization'], ['ledger', ledger.OPTIONS, 'GET', 'authorization'], ['photo', photo.OPTIONS, 'GET', 'authorization']] as const
  const ask = (origin: string | null) => new Request('http://localhost:3000/x', { method: 'OPTIONS', headers: { ...(origin !== null && { origin }), 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-other' } })
  const allowed = (response: Response) => Object.fromEntries([...response.headers].filter(([name]) => name.startsWith('access-control')))

  it.each(routes)('%s: the app may ask, for this method and these headers only', (_, options, method, headers) => {
    expect(allowed(options(ask(APP)))).toEqual({ 'access-control-allow-origin': APP, 'access-control-allow-methods': method, 'access-control-allow-headers': headers })
  })
  const others = ['Capacitor://localhost', 'capacitor://LOCALHOST', 'capacitor://localhost/', 'capacitor://localhost:80', 'capacitor://localhost.evil.com', 'http://localhost', 'https://localhost', 'https://evil.com', 'null', '', null]
  it.each(others)('%s: no header that allows anything', async origin => {
    for (const [, options] of routes) expect(allowed(options(ask(origin)))).toEqual({})
    const from: Record<string, string> = origin === null ? {} : { origin }
    for (const reply of [await readTrips({ ...bearer(B), ...from }), await readLedger({ ...bearer(B), ...from }), await readPhoto({ ...bearer(B), ...from }), await post('wasRecorded', ['r1'], { ...bearer(B), ...from }), await readTrips({ ...bearer('x'), ...from })]) {
      expect(allowed(reply)).toEqual({})
    }
  })
  it('the app can read answers and refusals, without cookies', async () => {
    const from = { origin: APP, 'sec-fetch-site': 'cross-site' }
    for (const reply of [await readTrips({ ...bearer(B), ...from }), await readLedger({ ...bearer('x'), ...from }), await readPhoto({ ...bearer(B), ...from }), await post('signOut', [], { ...bearer(B), ...from })]) {
      expect(allowed(reply)).toEqual({ 'access-control-allow-origin': APP })
      expect(reply.headers.get('vary')).toContain('Origin')
    }
  })
})

describe('the ledger for the app', () => {
  it('has the settlement of the website, worked out from the same records', async () => {
    const got = await result(await readLedger(bearer(B)))
    const view = buildSettlementView({ records: tables.expenses as never, memberIds: ['user-b', 'user-c', 'user-d'], meId: 'user-b', foreignCurrency: 'JPY', exchangeRate: 0.2134 })
    expect(got.settlement.view).toEqual(view)
    expect(view.breakdowns.some(b => b.receivedTWD > 0)).toBe(true)
    expect(got.settlement.line.text).toBeTruthy()
    expect(got.members.map((m: { id: string }) => m.id)).toEqual(['user-b', 'user-c', 'user-d'])
    expect(got.expenses).toHaveLength(3)
    expect(got.rateMissing).toBe(false)
  })
  it('asks for no bank account and no invite link', async () => {
    await readTrips(bearer(B)); await readLedger(bearer(B))
    // The ledgers, the caller's own name, and the ledger
    expect(selects).toHaveLength(3)
    expect(calls.map(c => c.path).join()).not.toMatch(/payment/)
    expect(selects.join()).not.toMatch(/payment|account|bank|invite_token|\*/)
  })
  it('is not there for somebody who is not in it, nor for an address that is none', async () => {
    expect((await readLedger(bearer(A))).status).toBe(404)
    expect((await readLedger(bearer(B), 'x')).status).toBe(404)
    tables.members = ['user-c', 'user-d'].map(person)
    const left = await readLedger(bearer(B))
    expect(left.status).toBe(404)
    expect(await result(left)).toEqual({ error: expect.any(String) })
  })
  it('cannot be read: no ledger rather than an empty one', async () => {
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => new URL(input).pathname.endsWith('/trips') ? json({ code: 'XX000', message: 'x' }, 500) : network(input, init))
    for (const reply of [await readLedger(bearer(B)), await readTrips(bearer(B))]) {
      expect(reply.status).toBe(500)
      expect(await result(reply)).toEqual({ error: expect.any(String) })
    }
  })
  it.each(['members', 'expenses'])('%s cut short by the database: no ledger rather than a wrong one', async list => {
    total[list] = 1001
    expect((await readLedger(bearer(B))).status).toBe(500)
  })
  it('the list of ledgers cut short: no list', async () => {
    total.trips = 1001
    expect((await readTrips(bearer(B))).status).toBe(500)
  })
  it('an amount that cannot be read: no settlement, which is not 已結清', async () => {
    (tables.expenses[0] as { amount: unknown }).amount = null
    expect((await result(await readLedger(bearer(B)))).settlement).toBeNull()
  })
  it('foreign amounts without a rate are marked', async () => {
    (tables.trips[0] as { exchange_rate: unknown }).exchange_rate = null
    expect((await result(await readLedger(bearer(B)))).rateMissing).toBe(true)
  })
})

describe('the other screens', () => {
  const readActivity = (headers: Record<string, string>, id = TRIP) => activity.GET(get(headers), { params: Promise.resolve({ id }) })
  const readReview = (headers: Record<string, string>) => review.GET(get(headers))
  beforeEach(() => {
    tables.trip_members = tables.members
    tables.activity_logs = [{ id: 'l1', action: 'expense.created', details: { title: '拉麵' }, created_at: '2026-01-01T00:00:00Z', actor_id: 'user-c', actor: { display_name: 'user-c' } }]
    tables.expense_splits = [{ expense_id: 'e1', settlement: { id: 'e1', amount: 50, currency: 'TWD', paid_at: '2026-01-01T00:00:00Z', trip_id: TRIP, paid_by: 'user-c', trip: { name: '東京' }, payer: { display_name: 'user-c' } } }]
  })

  it('what was done in the ledger, and what waits for me', async () => {
    expect(await result(await readActivity(bearer(B)))).toEqual({
      me: 'user-b', trip: { id: TRIP, name: '東京' }, names: { 'user-b': 'user-b', 'user-c': 'user-c', 'user-d': 'user-d' }, rows: tables.activity_logs,
    })
    expect(await result(await readReview(bearer(B)))).toEqual({ me: 'user-b', settlements: [expect.objectContaining({ id: 'e1', tripId: TRIP, amount: 50, payerName: 'user-c', self: false })] })
    expect(new Set(calls.map(c => c.who))).toEqual(new Set(['user-b']))
    expect(selects.join()).not.toMatch(/payment|account|bank|invite_token|\*/)
  })
  it('nothing for somebody who is not in the ledger, also when the database would show it', async () => {
    expect((await readActivity(bearer(A))).status).toBe(404)
    expect((await readActivity(bearer(B), 'x')).status).toBe(404)
    tables.trip_members = ['user-c', 'user-d'].map(person)
    const left = await readActivity(bearer(B))
    expect(left.status).toBe(404)
    expect(await result(left)).toEqual({ error: expect.any(String) })
    expect((await result(await readReview(bearer(A)))).settlements).toEqual([])
  })
  it.each([['no token', {}], ['a token that ended', bearer(tokenOf('nobody'))], ['no token at all in it', { authorization: 'Bearer ' }]])('%s, with a good cookie: refused', async (_, headers) => {
    for (const reply of [await readActivity(headers as Record<string, string>), await readReview(headers as Record<string, string>)]) expect(reply.status).toBe(401)
    expect(toDatabase()).toEqual([])
  })
  it('Auth does not answer: not a login that ended, and nothing is shown', async () => {
    auth = () => json({ msg: 'x' }, 500)
    for (const reply of [await readActivity(bearer(B)), await readReview(bearer(B))]) expect(reply.status).toBe(503)
  })
  it.each(['trip_members', 'activity_logs', 'expense_splits'])('%s cannot be read: no page rather than an empty one', async table => {
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => new URL(input).pathname.endsWith(`/${table}`) ? json({ code: 'XX000', message: 'x' }, 500) : network(input, init))
    expect((await (table === 'expense_splits' ? readReview : readActivity)(bearer(B))).status).toBe(500)
  })
  it.each(['createSettlement', 'confirmSettlement', 'rejectSettlement'])('%s with a token that ended: refused before the database', async name => {
    expect(await result(await post(name, [], bearer(tokenOf('nobody'))))).toEqual({ error: expect.any(String), access: 'login' })
    expect(toDatabase()).toEqual([])
  })
})

describe('a new ledger, and links into one', () => {
  const TOKEN = 'b0000000-0000-4000-8000-00000000000a'
  const C = tokenOf('user-c')
  const readNew = (headers: Record<string, string>) => newTrip.GET(get(headers))
  const readJoin = (headers: Record<string, string>, token = TOKEN) => join.GET(get(headers), { params: Promise.resolve({ token }) })
  const readClaim = (headers: Record<string, string>, token = TOKEN) => claim.GET(get(headers), { params: Promise.resolve({ token }) })
  const readAll = (headers: Record<string, string>) => Promise.all([readNew(headers), readJoin(headers), readClaim(headers)])
  const refuse = (message: string, code = 'P0001', status = 400) => () => json({ code, message }, status)
  beforeEach(() => {
    people.set(C, 'user-c')
    vi.stubGlobal('fetch', (input: string, init?: RequestInit) => String(input).includes('rter.info') ? rates() : network(input, init))
    rates = async () => json({ USDTWD: { Exrate: 32 }, USDJPY: { Exrate: 160 } })
    rpc = {
      peek_trip_invite: who => json(who === 'user-c' ? [{ offline_id: 'dad', member_name: '爸爸', expense_count: 3, amount: 999 }] : []),
      peek_member_claim: () => json([{ trip_name: '東京', member_name: '爸爸', expense_count: 3, current_name: null, trip_id: TRIP }]),
      join_trip: () => json(TRIP),
      join_trip_as: () => json([{ trip_id: TRIP, offline_name: '爸爸', already_done: false }]),
      claim_offline_member: () => json([{ trip_id: TRIP, offline_name: '爸爸', merged: false }]),
    }
  })
  let rates: () => Promise<Response>

  it('the rates, or none when the other website is slow or broken', async () => {
    expect(await result(await readNew(bearer(C)))).toMatchObject({ me: 'user-c', rates: { JPY: 0.2 } })
    rates = async () => { throw new Error('down') }
    expect((await result(await readNew(bearer(C)))).rates.JPY).toBeNull()
    vi.useFakeTimers()
    try {
      rates = () => new Promise(() => {})
      const late = readNew(bearer(C))
      await vi.advanceTimersByTimeAsync(3_000)
      expect((await result(await late)).rates.JPY).toBeNull()
    } finally { vi.useRealTimers() }
  })
  it('somebody who is not in the ledger sees names and how many entries, no ledger and no amounts', async () => {
    expect(await result(await readJoin(bearer(C)))).toEqual({ me: 'user-c', candidates: [{ offline_id: 'dad', member_name: '爸爸', expense_count: 3 }], joined: null, blocked: false })
    expect(await result(await readClaim(bearer(C)))).toEqual({ me: 'user-c', trip_name: '東京', member_name: '爸爸', expense_count: 3, current_name: null, seen_at: expect.stringMatching(/^\d{4}-.*Z$/), blocked: false })
    expect(new Set(calls.map(c => c.who))).toEqual(new Set(['user-c']))
  })
  it('the time of a link is from before it was read, and only there for one that counts', async () => {
    let asked = 0
    const peek = rpc.peek_member_claim
    rpc.peek_member_claim = (who, body) => { asked = Date.now(); vi.setSystemTime(asked + 5_000); return peek(who, body) }
    vi.useFakeTimers({ toFake: ['Date'] })
    try { expect(Date.parse((await result(await readClaim(bearer(C)))).seen_at)).toBeLessThanOrEqual(asked) } finally { vi.useRealTimers() }
    rpc.peek_member_claim = refuse('INVALID_CLAIM')
    expect(await result(await readClaim(bearer(C)))).not.toHaveProperty('seen_at')
  })
  it('a member hears that they are in it', async () => {
    expect(await result(await readJoin(bearer(B)))).toEqual({ me: 'user-b', candidates: [], joined: TRIP, blocked: false })
  })
  it('a link that is none, and a database that does not answer, are two things', async () => {
    rpc.peek_trip_invite = refuse('INVALID_TOKEN'); rpc.peek_member_claim = refuse('INVALID_CLAIM')
    for (const reply of [await readJoin(bearer(C)), await readClaim(bearer(C)), await readJoin(bearer(C), 'x'), await readClaim(bearer(C), 'x')]) {
      expect(reply.status).toBe(404)
      expect(await result(reply)).toEqual({ error: expect.stringContaining('連結') })
    }
    rpc.peek_trip_invite = rpc.peek_member_claim = refuse('x', 'XX000', 500)
    for (const reply of [await readJoin(bearer(C)), await readClaim(bearer(C))]) expect(reply.status).toBe(500)
  })
  it.each([['no token', {}], ['a token that ended', bearer(tokenOf('nobody'))]])('%s, with a good cookie: refused', async (_, headers) => {
    for (const reply of await readAll(headers as Record<string, string>)) expect(reply.status).toBe(401)
    expect(toDatabase()).toEqual([])
  })
  it('Auth does not answer: nothing is shown', async () => {
    auth = () => json({ msg: 'x' }, 500)
    for (const reply of await readAll(bearer(C))) expect(reply.status).toBe(503)
  })
  it.each(['createTrip', 'joinTrip', 'claimMember'])('%s with a token that ended: refused before the database', async name => {
    expect(await result(await post(name, [], bearer(tokenOf('nobody'))))).toEqual({ error: expect.any(String), access: 'login' })
    expect(toDatabase()).toEqual([])
  })
  it('joining answers with the ledger, and says who could not', async () => {
    expect(await result(await post('joinTrip', [TOKEN, null], bearer(C)))).toEqual({ tripId: TRIP })
    expect(await result(await post('joinTrip', [TOKEN, 'dad'], bearer(C)))).toEqual({ tripId: TRIP })
    rpc.join_trip_as = refuse('MEMBER_UNAVAILABLE')
    expect(await result(await post('joinTrip', [TOKEN, 'dad'], bearer(C)))).toEqual({ code: 'MEMBER_UNAVAILABLE', error: expect.stringContaining('剛剛被別人選走') })
    rpc.join_trip = refuse('x', '', 502)
    expect(await result(await post('joinTrip', [TOKEN, null], bearer(C)))).toMatchObject({ unsure: true })
  })
  it('a link used without an answer: sent again it says which ledger, unless it was not me', async () => {
    const shown = { trip: '東京', member: '爸爸', since: '2026-05-01T12:00:00.000Z' }, again = async (before: object | null) => result(await post('claimMember', [TOKEN, before], bearer(B)))
    expect(await again(null)).toEqual({ tripId: TRIP })
    rpc.claim_offline_member = refuse('INVALID_CLAIM')
    expect(await again(shown)).toEqual({ code: 'INVALID_CLAIM', error: expect.stringContaining('失效') })
    const mine = { trip_id: TRIP, actor_id: 'user-b', details: { offline_name: '爸爸' }, trips: { name: '東京' }, created_at: '2026-05-01T12:00:05.000Z' }
    for (const other of [{ actor_id: 'user-c' }, { details: { offline_name: '媽媽' } }, { trips: { name: '大阪' } }, { created_at: '2026-04-30T12:00:00.000Z' }]) {
      tables.activity_logs = [{ ...mine, ...other }]
      expect(await again(shown), JSON.stringify(other)).toEqual({ code: 'INVALID_CLAIM', error: expect.stringContaining('失效') })
    }
    tables.activity_logs = [mine]
    expect(await again(shown)).toEqual({ tripId: TRIP })
    // The clock of the database may be a little behind
    tables.activity_logs = [{ ...mine, created_at: '2026-05-01T11:59:30.000Z' }]
    expect(await again(shown)).toEqual({ tripId: TRIP })
    calls = []
    for (const since of [undefined, null, '', 'x', 0, 1777636800000, {}, ['2026-05-01T12:00:00.000Z'], '2026-05-01', '2026-13-01T12:00:00.000Z', '2026-05-01T12:00:00.000Z,x']) {
      expect(await again({ ...shown, since }), JSON.stringify(since)).toEqual({ code: 'INVALID_CLAIM', error: expect.stringContaining('失效') })
    }
    // What the website sends
    expect(await again(null)).toEqual({ code: 'INVALID_CLAIM', error: expect.stringContaining('失效') })
    expect(calls.map(c => c.path).join()).not.toContain('activity_logs')
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => new URL(input).pathname.endsWith('/activity_logs') ? json({ code: 'XX000', message: 'x' }, 500) : network(input, init))
    expect(await again(shown)).toMatchObject({ unsure: true })
  })
})

describe('the settings', () => {
  const read = (headers: Record<string, string>) => settings.GET(get(headers))
  const mine = { display_name: '小美', setting_versions: { name: 2 }, deleted_at: null as string | null }
  let profile: unknown
  beforeEach(() => {
    profile = mine
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const response = await network(input, init)
      return new URL(input).pathname.endsWith('/profiles') && profile ? json(profile) : response
    })
  })

  it('are those of 乙, without a bank account', async () => {
    expect(await result(await read(bearer(B)))).toEqual({
      me: 'user-b', deleted: false, name: '小美', versions: { name: 2 }, email: 'user-b@example.com', hiding: { people: [], reported: 0 },
    })
    expect(new Set(calls.map(c => c.who))).toEqual(new Set(['user-b']))
    expect(calls.map(c => c.path).join() + selects.join()).not.toMatch(/payment|account|bank|avatar|\*/)
  })
  it('say how many reports are open only to who handles them', async () => {
    expect(await result(await read(bearer(B)))).not.toHaveProperty('reports')
    const handler = '00000000-0000-4000-8000-00000000000a'
    vi.stubEnv('REPORT_HANDLERS', handler)
    people.set(tokenOf(handler), handler)
    vi.mocked(createAdminClient).mockReturnValue({ rpc: async () => ({ data: { waiting: 2, oldest: null }, error: null }) } as never)
    expect(await result(await read(bearer(tokenOf(handler))))).toMatchObject({ me: handler, reports: { waiting: 2, hours: null } })
    expect(await result(await read(bearer(B)))).not.toHaveProperty('reports')
  })
  it('deleted halfway: says so and nothing else', async () => {
    profile = { ...mine, deleted_at: '2026-01-01' }
    expect(await result(await read(bearer(B)))).toEqual({ me: 'user-b', deleted: true })
  })
  it('no versions, or no profile: an error instead of a form that cannot be saved', async () => {
    for (const broken of [{ ...mine, setting_versions: null }, { display_name: 'x' }]) {
      profile = broken
      expect((await read(bearer(B))).status).toBe(500)
    }
  })
  it.each([['no token', {}], ['a token that ended', bearer(tokenOf('nobody'))]])('%s, with a good cookie: refused', async (_, headers) => {
    expect((await read(headers as Record<string, string>)).status).toBe(401)
    expect(toDatabase()).toEqual([])
  })
  it('Auth does not answer: nothing is shown', async () => {
    auth = () => json({ msg: 'x' }, 500)
    expect((await read(bearer(B))).status).toBe(503)
  })
  it.each(['updateDisplayName', 'deleteAccount', 'saveAppleGrant'])('%s with a token that ended: refused, nothing is touched', async name => {
    vi.mocked(createAdminClient).mockReset()
    expect(await result(await post(name, [], bearer(tokenOf('nobody'))))).toEqual({ error: expect.any(String), access: 'login' })
    expect(toDatabase()).toEqual([])
    expect(createAdminClient).not.toHaveBeenCalled()
  })
  it('a name from the form of somebody else is not saved', async () => {
    const reply = await post('updateDisplayName', [{ requestId: TRIP, versions: { name: 1 }, earlier: [] }, 'user-a', {}], bearer(B))
    expect(await result(reply)).toEqual({ error: expect.stringContaining('帳號換了') })
    expect(toDatabase()).toEqual([])
  })
  it('deletes the owner of the token, not of the cookie, and never says so when it stopped halfway', async () => {
    const touched: unknown[] = [], deleteUser = vi.fn().mockResolvedValue({ error: null })
    const only = (column: string, id: string) => { touched.push([column, id]); return Promise.resolve({ error: null }) }
    vi.mocked(createAdminClient).mockReturnValue({ from: () => ({ delete: () => ({ eq: only }), update: () => ({ eq: only }), select: () => ({ eq: () => ({ abortSignal: async () => ({ data: [], error: null }) }) }) }), auth: { admin: { deleteUser } } } as never)
    expect(await result(await post('deleteAccount', [], bearer(B)))).toEqual({ success: true })
    expect(touched).toEqual([['user_id', 'user-b'], ['user_id', 'user-b'], ['id', 'user-b']])
    expect(deleteUser).toHaveBeenCalledExactlyOnceWith('user-b')
    deleteUser.mockResolvedValue({ error: { message: 'x' } })
    expect(await result(await post('deleteAccount', [], bearer(B)))).toMatchObject({ unsure: true })
  })
})

/** Every write of the screens 成員 and 帳本設定: with what, what the database function is called, and who it refuses how. */
const stamp = { requestId: 'r1', versions: { name: 1, type: 1, dates: 1, rate: 1, manager: 1 }, earlier: [] }
const MANAGE: [string, unknown[], string, string, string | null][] = [
  // name, arguments, function, refusal of somebody who is not in the ledger, refusal of a member without the right (null = every member may)
  ['addOfflineMember', [TRIP, '爸爸'], 'add_offline_member', 'NOT_MEMBER', null],
  ['renameOfflineMember', [stamp, TRIP, 'user-d', '老爸'], 'save_profile_name', 'NOT_MEMBER', null],
  ['removeOfflineMember', [TRIP, 'user-d', '爸爸'], 'remove_offline_member', 'NOT_MEMBER', null],
  ['createMemberClaim', ['user-d'], 'create_member_claim', 'NOT_MEMBER', 'NOT_OWNER'],
  ['previewMemberMerge', [TRIP, 'user-d', 'user-c', {}], 'preview_member_merge', 'NOT_MEMBER', 'NOT_OWNER'],
  ['mergeOfflineMember', [TRIP, 'user-d', 'user-c', 'v1', {}, 0.2134], 'merge_offline_member', 'NOT_MEMBER', 'NOT_OWNER'],
  ['unbindMember', [TRIP, 'user-c'], 'unbind_member', 'NOT_MEMBER', 'NOT_OWNER'],
  ['setTripManager', [stamp, TRIP, 'user-c', true], 'save_trip_manager', 'NOT_MEMBER', 'NOT_OWNER'],
  ['updateExchangeRate', [stamp, TRIP, 'JPY', 0.21], 'save_trip_rate', 'NOT_MEMBER', null],
  ['updateTripCurrency', [stamp, TRIP, 'JPY', 0.21, '開啟'], 'save_trip_currency', 'NOT_MEMBER', null],
]
const ended = bearer(tokenOf('nobody'))
const refusal = (message: string) => json({ code: 'P0001', message }, 400)

describe('the members and the ledger itself', () => {
  const form = () => { const info = new FormData(); for (const [key, value] of Object.entries({ name: '京都', type: 'travel', date_mode: 'none' })) info.set(key, value); return info }
  /** updateTripInfo comes with a form */
  function postInfo(headers: Record<string, string>) {
    const body = form()
    body.set('$form', '1'); body.set('$name', 'updateTripInfo'); body.set('$args', JSON.stringify([stamp, TRIP, ['name']]))
    return write.POST(new Request('http://localhost:3000/api/write', { method: 'POST', body, headers: { 'x-write': '1', ...headers } }))
  }

  it.each([...MANAGE.map(([name, args]) => [name, (headers: Record<string, string>) => post(name, args, headers)] as const),
    ['updateTripInfo', postInfo] as const, ['deleteTrip', (headers: Record<string, string>) => post('deleteTrip', [TRIP], headers)] as const,
  ])('%s with a token that ended and a good cookie: refused before the database', async (_, send) => {
    expect(await result(await send(ended))).toEqual({ error: expect.any(String), access: 'login' })
    expect(toDatabase()).toEqual([])
  })

  it.each(MANAGE)('%s: asks the database as the owner of the token, and says who may not', async (name, args, fn, outside, member) => {
    for (const message of [outside, member]) {
      if (!message) continue
      rpc = { [fn]: () => refusal(message) }
      calls = []
      const said = await result(await post(name, args, bearer(B)))
      expect(said.error).toMatch(/[一-鿿]/)
      expect(said).not.toHaveProperty('success')
      expect(said.unsure).toBeUndefined()
      expect(calls.filter(c => c.path.endsWith(`/${fn}`)).map(c => c.who)).toEqual(['user-b'])
    }
    expect(sendPush).not.toHaveBeenCalled()
  })

  it('updateTripInfo is refused for a member who is not the creator', async () => {
    rpc = { save_trip_info: () => refusal('NOT_OWNER') }
    expect(await result(await postInfo(bearer(B)))).toEqual({ error: expect.stringContaining('只有帳本建立者') })
    expect(calls.find(c => c.path.endsWith('save_trip_info'))?.who).toBe('user-b')
  })

  it.each([...MANAGE.filter(([name]) => name !== 'previewMemberMerge').map(([name, args, fn]) => [name, args, fn] as const)])('%s without an answer of the database: nobody knows, and it is not sent again', async (name, args, fn) => {
    rpc = { [fn]: () => json({ message: 'upstream timed out' }, 504) }
    const said = await result(await post(name, args, bearer(B)))
    expect(said.unsure === true || said.code === 'UNKNOWN').toBe(true)
    expect(said).not.toHaveProperty('success')
    expect(calls.filter(c => c.path.endsWith(`/${fn}`))).toHaveLength(1)
  })

  it('a merge and its undo tell the others, as the owner of the token', async () => {
    tables.trip_members = tables.members
    rpc = {
      merge_offline_member: () => json({ offline_name: '爸爸', already_done: false }),
      unbind_member: () => json({ merged: true, restored: 1, changed: [], deleted: 0 }),
    }
    for (const [name, args] of [['mergeOfflineMember', [TRIP, 'user-d', 'user-c', 'v1', {}, 0.2134]], ['unbindMember', [TRIP, 'user-c']]] as const) {
      sendPush.mockReset()
      expect(await result(await post(name, [...args], bearer(B)))).not.toHaveProperty('error')
      await vi.waitFor(() => expect(sendPush).toHaveBeenCalledTimes(1))
      expect(sendPush.mock.calls[0][0]).toEqual(['user-c', 'user-d'])
    }
  })

  describe('deleteTrip', () => {
    const answer = (count: number, left: unknown[]) => {
      const asked: string[] = []
      vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
        const url = new URL(input)
        if (!url.pathname.endsWith('/trips')) return network(input, init)
        const method = init?.method ?? 'GET'
        asked.push(`${method} ${url.searchParams.get('created_by')}`)
        return method === 'DELETE' ? new Response(null, { status: 204, headers: { 'content-range': `*/${count}` } }) : json(left)
      })
      return asked
    }
    it('only asks for a ledger of the owner of the token', async () => {
      const asked = answer(1, [])
      expect(await result(await post('deleteTrip', [TRIP], bearer(B)))).toEqual({ success: true })
      expect(asked).toEqual(['DELETE eq.user-b'])
    })
    it('a member who did not make it: refused', async () => {
      answer(0, [{ id: TRIP }])
      expect(await result(await post('deleteTrip', [TRIP], bearer(B)))).toEqual({ error: '只有帳本建立者可以刪除帳本' })
    })
  })
})

describe('the screens 成員 and 帳本設定', () => {
  const readMembers = (headers: Record<string, string>, id = TRIP) => members.GET(get(headers), { params: Promise.resolve({ id }) })
  const readTripSettings = (headers: Record<string, string>, id = TRIP) => tripSettings.GET(get(headers), { params: Promise.resolve({ id }) })
  const both = [readMembers, readTripSettings]
  const row = (id: string, more: object = {}, manager = false) => ({ user_id: id, is_manager: manager, setting_versions: { manager: 3 }, profiles: { ...person(id).profiles, setting_versions: { name: 2 }, ...more } })
  const binding = { user_id: 'user-c', offline_name: '阿明', merged: true, can_undo: true }
  const all = () => json([{ ...binding, secret: 'x' }])
  beforeEach(() => {
    Object.assign(tables.trips[0] as object, { invite_token: 'i1', setting_versions: { name: 1, type: 1, dates: 1, rate: 1 } })
    tables.members = [row('user-b'), row('user-c', {}, true), row('user-d', { offline_trip_id: TRIP })]
    ;(tables.expenses[2] as { expense_splits: { approval_status: string }[] }).expense_splits[0].approval_status = 'pending'
    rpc = { trip_member_bindings: all }
  })

  it('the creator: everybody, the link, who took over whom, and what can be saved', async () => {
    const got = await result(await readMembers(bearer(B)))
    expect(got).toMatchObject({ me: 'user-b', trip: { id: TRIP, name: '東京', created_by: 'user-b' }, inviteUrl: 'http://localhost:3000/join/i1', canManage: true, bindings: [binding], pendingReceivers: ['user-b'] })
    expect(got.bindings[0]).not.toHaveProperty('secret')
    expect(got.members.map((m: Record<string, unknown>) => [m.id, m.is_manager, !!m.setting_versions, !!m.manager_versions])).toEqual([['user-b', false, false, true], ['user-c', true, false, true], ['user-d', false, true, true]])
    selects = []
    const settings = await result(await readTripSettings(bearer(B)))
    expect(settings).toMatchObject({ me: 'user-b', isCreator: true, versions: { rate: 1 }, rates: null, accounts: [{ id: 'user-c', manager: true, versions: { manager: 3 } }] })
    expect(selects.join()).not.toContain('invite_token')
  })
  it('a manager may manage, another member may not and is told less', async () => {
    ;(tables.trips[0] as { created_by: string }).created_by = 'user-c'
    tables.members = [row('user-b', {}, true), row('user-c'), row('user-d', { offline_trip_id: TRIP })]
    expect(await result(await readMembers(bearer(B)))).toMatchObject({ canManage: true, bindings: [binding] })
    tables.members = [row('user-b'), row('user-c'), row('user-d', { offline_trip_id: TRIP })]
    calls = []
    const got = await result(await readMembers(bearer(B)))
    expect(got).toMatchObject({ canManage: false, bindings: [], pendingReceivers: [] })
    expect(JSON.stringify(got)).not.toContain('manager_versions')
    expect(calls.map(c => c.path).join()).not.toContain('trip_member_bindings')
    expect(await result(await readTripSettings(bearer(B)))).toMatchObject({ isCreator: false, accounts: [] })
  })
  it('nothing about bank accounts, neither in the members nor in the preview of a merge', async () => {
    const both = (id: string, mine: number, theirs: number) => ({ expense_id: id, shares: [{ user_id: 'user-b', add: mine }, { user_id: 'user-c', add: theirs }] })
    const preview = { version: 'v1', choices: { x: 'add', xx: 'add' }, expenses: [both('x', 334, 666), both('xx', 33.34, 66.66)], settlements: [], expense_count: 2 }
    rpc.preview_member_merge = () => json(preview)
    const said = [await result(await readMembers(bearer(B))), await result(await readTripSettings(bearer(B))), await result(await post('previewMemberMerge', [TRIP, 'user-d', 'user-c', {}], bearer(B)))]
    expect(said[2].preview).toMatchObject({ ...preview, exchangeRate: 0.2134 })
    expect(JSON.stringify(said)).not.toMatch(/payment|bank|account_/)
    expect(calls.map(c => c.path).join()).not.toMatch(/payment/)
    expect(selects.join()).not.toMatch(/payment|account|bank|\*/)
  })
  it('the currency can be chosen while there is none, or nothing was spent', async () => {
    tables.expenses = []
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => String(input).startsWith('https://tw.rter.info/') ? json({ USDTWD: { Exrate: 32 }, USDJPY: { Exrate: 160 } }) : network(input, init))
    expect((await result(await readTripSettings(bearer(B)))).rates.JPY).toBeCloseTo(0.2)
  })
  it('not there for somebody who is not in it, also when the database would show it', async () => {
    tables.members = [row('user-c'), row('user-d')]
    for (const read of both) {
      for (const reply of [await read(bearer(A)), await read(bearer(B), 'x'), await read(bearer(B))]) {
        expect(reply.status).toBe(404)
        expect(JSON.stringify(await result(reply))).not.toContain('i1')
      }
    }
  })
  it('a good cookie without a good token: refused before the database', async () => {
    for (const read of both) for (const headers of [{}, ended, { authorization: 'Bearer ' }]) expect((await read(headers as Record<string, string>)).status).toBe(401)
    expect(toDatabase()).toEqual([])
    auth = () => json({ msg: 'x' }, 500)
    for (const read of both) expect((await read(bearer(B))).status).toBe(503)
  })
  it('a part that is missing: an error instead of a page that is wrong', async () => {
    rpc = { trip_member_bindings: () => json({ code: 'XX000', message: 'x' }, 500) }
    expect((await readMembers(bearer(B))).status).toBe(500)
    rpc = { trip_member_bindings: all }
    Object.assign(tables.trips[0] as object, { invite_token: null, setting_versions: null })
    for (const read of both) expect((await read(bearer(B))).status).toBe(500)
  })
})
