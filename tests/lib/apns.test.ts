import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// A stand-in for Apple on this machine; nothing here ever reaches the real one.
const { db, build } = vi.hoisted(() => ({ db: { rpc: vi.fn(), subs: vi.fn(), remove: vi.fn() }, build: vi.fn() }))
vi.mock('@block65/webcrypto-web-push', () => ({ buildPushPayload: build }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    // Who hides anything: tests/actions/notices.test.ts
    rpc: (name: string, args: object) => ({ abortSignal: async (signal: AbortSignal) => name === 'who_hides' ? { data: [], error: null } : db.rpc(name, args, signal) }),
    from: (table: string) => ({ select: () => ({ in: () => ({ order: db.subs }) }), delete: () => ({ in: (_: string, ids: string[]) => db.remove(table, ids) }) }),
  }),
}))
import { sendNotices, sendPushToUsers } from '@/lib/push'
import {
  allSettledNotices, appMessage, expenseAddedPayload, expenseChangedNotices, memberBoundPayload, memberUndonePayload, recordDeletedNotices,
  settlementConfirmedPayload, settlementRecordedPayload, settlementRejectedPayload, type NoticeRecord, type NotificationPayload,
} from '@/lib/notify'

const MINUTE = 60_000
const payload = expenseAddedPayload('小明的拉麵 500', 't1')
type Asked = { host: string; path: string; headers: IncomingHttpHeaders; body: { aps: { alert: { title: string; body: string } }; url: string } }
let asked: Asked[]
let answer: (res: ServerResponse, path: string) => void
let keys: CryptoKeyPair
let pem: string
let stored: Map<string, { token: string; at: number }>
let phones: { id: string; user_id: string; token: string; environment: string }[]
let web: string[]
let onWeb: (url: string, signal: AbortSignal) => Promise<Response>
const errors = () => JSON.stringify([vi.mocked(console.error).mock.calls, vi.mocked(console.warn).mock.calls])

const apple = createServer((req, res) => {
  let raw = ''
  req.on('data', part => { raw += part }).on('end', () => {
    asked.push({ host: String(req.headers['x-host']), path: req.url!, headers: req.headers, body: JSON.parse(raw) })
    answer(res, req.url!)
  })
})
const realFetch = globalThis.fetch
async function network(input: string, init: RequestInit): Promise<Response> {
  const url = new URL(input)
  if (!url.host.endsWith('push.apple.com')) { web.push(input); return onWeb(input, init.signal!) }
  const { port } = apple.address() as AddressInfo
  return realFetch(`http://127.0.0.1:${port}${url.pathname}`, { ...init, headers: { ...init.headers, 'x-host': url.host } })
}
const refuse = (status: number, reason: string) => (res: ServerResponse) => { res.writeHead(status).end(JSON.stringify({ reason })) }

/** The two functions of 0037, see supabase/tests/device_tokens.sh for the real ones. */
async function database(name: string, args: Record<string, string>) {
  const held = (signer: string) => { const row = stored.get(signer); return row && Date.now() - row.at < 50 * MINUTE ? row.token : null }
  const fresh = () => held(args.p_signer)
  if (name === 'apns_outbox') {
    const signers = Object.entries(args.p_signers as unknown as Record<string, string>)
    return { data: { devices: phones.filter(p => args.p_user_ids.includes(p.user_id)), provider_tokens: Object.fromEntries(signers.map(([environment, signer]) => [environment, held(signer)])) }, error: null }
  }
  if (!fresh()) stored.set(args.p_signer, { token: args.p_token, at: Date.now() })
  return { data: fresh(), error: null }
}
const phone = (user: string, n: number, environment = 'production') => ({ id: `${user}-p${n}`, user_id: user, token: `${user.charCodeAt(0).toString(16)}${String(n).padStart(62, '0')}`, environment })
const browser = (user: string, n: number) => ({ id: `${user}-w${n}`, user_id: user, endpoint: `https://web.test/${user}/${n}`, p256dh: 'p', auth: 'a' })
const settings = () => ({ APNS_TEAM_ID: 'TEAM123456', APNS_TOPIC: 'cc.example.app', APNS_SANDBOX_KEY_ID: 'SANDBOX123', APNS_SANDBOX_PRIVATE_KEY: pem, APNS_PRODUCTION_KEY_ID: 'KEY1234567', APNS_PRODUCTION_PRIVATE_KEY: pem })
const many = <T>(count: number, make: (n: number) => T) => Array.from({ length: count }, (_, n) => make(n))
const send = (...users: string[]) => sendPushToUsers(users, payload, Date.now())
const tokensUsed = () => [...new Set(asked.map(a => a.headers.authorization))]

beforeAll(async () => {
  await new Promise<void>(ready => apple.listen(0, '127.0.0.1', ready))
  keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  pem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(await crypto.subtle.exportKey('pkcs8', keys.privateKey)).toString('base64').replace(/(.{64})/g, '$1\n')}\n-----END PRIVATE KEY-----\n`
})
afterAll(() => { apple.closeAllConnections(); apple.close() })
beforeEach(() => {
  asked = []; web = []; stored = new Map(); phones = [phone('a', 1)]
  answer = res => { res.writeHead(200).end() }
  onWeb = async () => new Response(null, { status: 201 })
  db.rpc.mockReset().mockImplementation(database)
  db.subs.mockReset().mockResolvedValue({ data: [browser('a', 1)], error: null })
  db.remove.mockReset().mockResolvedValue({ error: null })
  build.mockReset().mockResolvedValue({ method: 'POST' })
  vi.stubGlobal('fetch', network)
  for (const [name, value] of Object.entries(settings())) vi.stubEnv(name, value)
  vi.spyOn(console, 'error').mockReset().mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockReset().mockImplementation(() => {})
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe('switched off', () => {
  it.each([[[]], [['APNS_PRODUCTION_KEY_ID']], [['APNS_TEAM_ID', 'APNS_TOPIC']], [['APNS_TEAM_ID', 'APNS_TOPIC', 'APNS_SANDBOX_KEY_ID', 'APNS_PRODUCTION_PRIVATE_KEY']], [['APNS_SANDBOX_KEY_ID', 'APNS_SANDBOX_PRIVATE_KEY', 'APNS_TEAM_ID']], [['APNS_SANDBOX_KEY_ID', 'APNS_SANDBOX_PRIVATE_KEY', 'APNS_TOPIC']]])('with only %j set: the website as before, nothing else', async set => {
    for (const name of Object.keys(settings())) if (!(set as string[]).includes(name)) vi.stubEnv(name, '')
    await send('a')
    expect([web, asked, db.rpc.mock.calls]).toEqual([['https://web.test/a/1'], [], []])
    expect(build.mock.calls[0][0]).toEqual({ data: payload, options: { ttl: 259_200 } })
    expect(vi.mocked(console.error)).toHaveBeenCalledTimes(set.length ? 1 : 0)
    expect(errors()).not.toContain('PRIVATE KEY')
  })
})

describe('what Apple gets', () => {
  it('one request for each phone, to the environment it is registered with, signed with the key', async () => {
    phones = [phone('a', 1), phone('a', 2, 'sandbox'), phone('b', 1)]
    await sendNotices([{ to: 'a', payload }, { to: 'b', payload: settlementRecordedPayload('小明', 'NT$500') }], Date.now())
    expect(asked.map(a => [a.host, a.path]).sort()).toEqual([
      ['api.push.apple.com', `/3/device/${phone('a', 1).token}`], ['api.push.apple.com', `/3/device/${phone('b', 1).token}`], ['api.sandbox.push.apple.com', `/3/device/${phone('a', 2).token}`],
    ])
    const { headers, body } = asked.find(a => a.path.endsWith(phone('a', 1).token))!
    expect(headers).toMatchObject({ 'apns-topic': 'cc.example.app', 'apns-push-type': 'alert', 'apns-priority': '10' })
    expect(Math.abs(Number(headers['apns-expiration']) - Date.now() / 1000 - 259_200)).toBeLessThan(5)
    expect(body).toEqual({ aps: { alert: { title: '你被加進一筆帳', body: '有一筆新的費用和你有關，已計入結算。' }, sound: 'default' }, url: '/trips/t1' })

    const [scheme, jwt] = headers.authorization!.split(' ')
    const [head, claims, signature] = jwt.split('.')
    const read = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString())
    expect([scheme, read(head), read(claims)]).toEqual(['bearer', { alg: 'ES256', kid: 'KEY1234567' }, { iss: 'TEAM123456', iat: expect.any(Number) }])
    expect(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, keys.publicKey, Buffer.from(signature, 'base64url'), Buffer.from(`${head}.${claims}`))).toBe(true)
  })
  it('each environment has its own key and provider token', async () => {
    phones = [phone('a', 1), phone('a', 2, 'sandbox')]
    await send('a')
    const kid = Object.fromEntries(asked.map(a => [a.host, JSON.parse(Buffer.from(a.headers.authorization!.split(/[ .]/)[1], 'base64url').toString()).kid]))
    expect(kid).toEqual({ 'api.push.apple.com': 'KEY1234567', 'api.sandbox.push.apple.com': 'SANDBOX123' })
  })
  it.each([['sandbox', 'PRODUCTION'], ['production', 'SANDBOX']])('only the environment that has a key: %s', async (environment, other) => {
    for (const name of [`APNS_${other}_KEY_ID`, `APNS_${other}_PRIVATE_KEY`]) vi.stubEnv(name, '')
    phones = [phone('a', 1), phone('a', 2, 'sandbox')]
    await send('a')
    expect(asked.map(a => a.host)).toEqual([environment === 'sandbox' ? 'api.sandbox.push.apple.com' : 'api.push.apple.com'])
    expect(errors()).toBe('[[],[]]')
  })
  it('a key that cannot be read stops its own environment only', async () => {
    vi.stubEnv('APNS_SANDBOX_PRIVATE_KEY', 'c2VjcmV0')
    phones = [phone('a', 1), phone('a', 2, 'sandbox')]
    await send('a')
    expect(asked.map(a => a.host)).toEqual(['api.push.apple.com'])
    expect(errors()).toContain('sandbox')
  })
  it('takes a key pasted on one line', async () => {
    vi.stubEnv('APNS_PRODUCTION_PRIVATE_KEY', pem.replace(/\n/g, '\\n'))
    await send('a')
    expect(asked).toHaveLength(1)
  })
  it('has no amounts and nothing that people typed, for every notice there is', () => {
    const record = (over: Partial<NoticeRecord>): NoticeRecord => ({
      id: 'e', kind: 'expense', title: '小明的拉麵', amount: 500, currency: 'TWD', paid_by: 'b', created_by: 'b', trip_id: 't1', created_at: '2026-01-01', paid_at: '2026-01-01',
      expense_splits: [{ expense_id: 'e', user_id: 'a', amount: 250, approval_status: 'approved' }, { expense_id: 'e', user_id: 'b', amount: 250, approval_status: 'approved' }], ...over,
    } as unknown as NoticeRecord)
    const members = new Map(['a', 'b'].map(id => [id, { name: '小明', reachable: true }]))
    const paid = record({ id: 's', kind: 'settlement', amount: 250, paid_by: 'a', expense_splits: [{ expense_id: 's', user_id: 'b', amount: 250, approval_status: 'approved' }] as never })
    const all: (NotificationPayload | undefined)[] = [
      payload, settlementConfirmedPayload('NT$500', 't1'), settlementRejectedPayload('NT$500', 't1'), settlementRecordedPayload('小明', 'NT$500'),
      memberBoundPayload('小明', '阿姨', false, 't1'), memberBoundPayload('小明', '阿姨', true, 't1'), memberUndonePayload('小明', 't1'),
      expenseChangedNotices('b', record({}), record({ amount: 600 }), members)[0]?.payload,
      recordDeletedNotices('b', record({}), members)[0]?.payload, recordDeletedNotices('b', paid, members)[0]?.payload,
      allSettledNotices('b', record({}), { name: '小明的帳本', foreign_currency: null, exchange_rate: null, records: [record({}), paid] }, members)?.[0]?.payload,
      allSettledNotices('b', record({}), { name: '小明的帳本', foreign_currency: null, exchange_rate: null, records: [record({}), paid, { ...paid, id: 'self', expense_splits: [{ expense_id: 'self', user_id: 'a', amount: 250, approval_status: 'pending' }] as never }] }, members)?.[0]?.payload,
    ]
    const shown = all.map(notice => appMessage(notice!))
    expect(new Set(shown.map(m => m.body)).size).toBe(all.length)
    shown.forEach((message, i) => {
      expect([message.title, message.url]).toEqual([all[i]!.title, all[i]!.url])
      expect(message.title + message.body).not.toMatch(/小明|阿姨|拉麵|\d|NT/)
    })
    expect(JSON.stringify(appMessage({ title: '小明還了 500', body: '小明', url: '/x' }))).not.toMatch(/小明|500/)
  })
})

describe('what Apple answers', () => {
  it('410: that phone is forgotten, by the id it was read with; the others stay', async () => {
    phones = many(3, n => phone('a', n))
    answer = (res, path) => path.endsWith(phones[1].token) ? refuse(410, 'Unregistered')(res) : res.writeHead(200).end()
    await send('a')
    expect(db.remove.mock.calls).toEqual([['device_tokens', ['a-p1']]])
  })
  it.each([[400, 'BadDeviceToken'], [403, 'ExpiredProviderToken'], [404, 'BadPath'], [429, 'TooManyProviderTokenUpdates'], [500, 'InternalServerError'], [503, 'Shutdown']])('%i %s: kept, sent once, logged without the phone', async (status, reason) => {
    answer = refuse(status, reason)
    await send('a')
    expect([asked.length, web.length, db.remove.mock.calls]).toEqual([1, 1, []])
    expect(errors()).toContain(reason)
    expect(errors()).not.toContain(phones[0].token)
  })
  it.each<[string, string, typeof answer]>([
    ['nonsense', '502', res => { res.writeHead(502).end('<html>') }],
    ['nothing at all', 'Apple did not answer', res => { res.socket!.destroy() }],
    ['another address', '307', res => { res.writeHead(307, { location: '/elsewhere' }).end() }],
  ])('%s: kept, sent once', async (_, logged, odd) => {
    answer = odd
    await send('a')
    expect([asked.length, web, db.remove.mock.calls]).toEqual([1, ['https://web.test/a/1'], []])
    expect(errors()).toContain(logged)
    expect(errors()).not.toContain(phones[0].token)
  })
  it('a phone that cannot be forgotten does not matter to anybody else', async () => {
    answer = refuse(410, 'Unregistered')
    onWeb = async () => new Response(null, { status: 410 })
    db.remove.mockImplementation(async table => { if (table === 'device_tokens') throw new Error('x'); return { error: null } })
    await send('a')
    expect(db.remove.mock.calls.map(([table]) => table).sort()).toEqual(['device_tokens', 'push_subscriptions'])
  })
})

describe('one provider token for all instances', () => {
  // Only the clock: the server needs real timers
  const at = (minutes: number) => vi.setSystemTime(new Date(Date.UTC(2026, 0, 1, 0, minutes)))
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); at(0) })

  it('stays the same for 49 minutes, then changes once', async () => {
    for (const minute of [0, 19, 49]) { at(minute); await send('a') }
    expect([asked.length, tokensUsed().length]).toEqual([3, 1])
    for (const minute of [51, 71, 100]) { at(minute); await send('a') }
    expect([asked.length, tokensUsed().length]).toEqual([6, 2])
  })
  it('two at once: both offer, both use the one that was kept', async () => {
    await Promise.all([send('a'), send('a')])
    expect(db.rpc.mock.calls.filter(([name]) => name === 'share_provider_token')).toHaveLength(2)
    expect([asked.length, tokensUsed().length]).toEqual([2, 1])
  })
  it('corrected settings do not wait for the wrong ones to grow old', async () => {
    await send('a')
    vi.stubEnv('APNS_TEAM_ID', 'TEAM999999')
    await send('a')
    expect(tokensUsed()).toHaveLength(2)
  })
  it.each<[string, (name: string, args: Record<string, string>) => unknown]>([
    ['cannot be read', () => ({ data: null, error: { code: 'PGRST202' } })],
    ['is not a list', () => ({ data: { devices: 'x' }, error: null })],
    ['cannot be stored', (name, args) => name === 'apns_outbox' ? database(name, args) : { data: null, error: { code: '' } }],
    ['is refused by the database', (name, args) => name === 'apns_outbox' ? database(name, args) : { data: null, error: null }],
    ['comes back as something else', (name, args) => name === 'apns_outbox' ? database(name, args) : { data: 'x y', error: null }],
    ['connection breaks', () => { throw new TypeError('fetch failed') }],
  ])('%s: no notice for phones, logged; the website as before', async (_, broken) => {
    db.rpc.mockImplementation(async (name, args) => broken(name, args))
    await send('a')
    expect([asked, web]).toEqual([[], ['https://web.test/a/1']])
    expect(errors()).toContain('No notices for the app this time')
  })
  it('a key that cannot be read: the same, and the log does not have it', async () => {
    vi.stubEnv('APNS_PRODUCTION_PRIVATE_KEY', 'c2VjcmV0LXNlY3JldA==')
    await send('a')
    expect([asked, web.length]).toEqual([[], 1])
    expect(errors()).toContain('No notices for the app this time')
    expect(errors()).not.toContain('c2VjcmV0')
  })
  it('nobody has a phone: none is made', async () => {
    phones = []
    await send('a')
    expect(db.rpc.mock.calls.map(([name]) => name)).toEqual(['apns_outbox'])
    expect(errors()).toBe('[[],[]]')
  })
})

describe('browsers and phones together', () => {
  // No server here: these are about time
  const silent = (signal: AbortSignal) => new Promise<Response>((_, fail) => signal.addEventListener('abort', () => fail(new Error('timeout'))))
  let toApple: (signal: AbortSignal) => Promise<Response>
  let log: string[]
  let open = 0, most = 0
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => { const c = new AbortController(); setTimeout(() => c.abort(), ms); return c.signal })
    log = []; open = 0; most = 0
    toApple = async () => new Response(null, { status: 200 })
    vi.stubGlobal('fetch', async (url: string, { signal }: RequestInit) => {
      const isWeb = url.startsWith('https://web.test')
      log.push(isWeb ? url.replace('https://web.test/', 'web ') : `app ${phones.find(p => url.endsWith(p.token))!.id}`)
      most = Math.max(most, ++open)
      try { return await (isWeb ? onWeb(url, signal!) : toApple(signal!)) } finally { open-- }
    })
    // Hashing and signing take real time, which fake timers do not wait for
    vi.spyOn(crypto.subtle, 'digest').mockResolvedValue(new ArrayBuffer(32))
    db.rpc.mockImplementation(async (_, args) => ({ data: { devices: phones.filter(p => args.p_user_ids.includes(p.user_id)), provider_tokens: { production: 'x.y.z' } }, error: null }))
  })
  const run = async (users: string[], ms = 30_000) => { const done = send(...users); await vi.advanceTimersByTimeAsync(ms); return done }
  const count = (kind: string) => log.filter(entry => entry.startsWith(kind)).length

  it('no more than 34 in total and 6 at a time; nobody loses their newest browser, everybody has a turn before a second one', async () => {
    const people = many(20, n => String.fromCharCode(97 + n))
    db.subs.mockResolvedValue({ data: people.flatMap(user => many(3, n => browser(user, n))), error: null })
    phones = people.slice(0, 10).flatMap(user => many(2, n => phone(user, n)))
    onWeb = async () => { await new Promise(r => setTimeout(r, 100)); return new Response(null, { status: 201 }) }
    toApple = async () => { await new Promise(r => setTimeout(r, 100)); return new Response(null, { status: 200 }) }
    await run(people)
    expect([log.length, most]).toEqual([34, 6])
    expect([log.filter(entry => /^web \w\/0$/.test(entry)).length, log.filter(entry => entry.endsWith('-p0')).length]).toEqual([20, 10])
    expect(vi.mocked(console.warn).mock.calls).toEqual([['Push notices given up', { outOfTime: 0, overLimit: 80 - 34 }]])
  })
  it('browsers that never answer do not keep a phone waiting', async () => {
    db.subs.mockResolvedValue({ data: many(30, n => browser('a', n)), error: null })
    onWeb = (_, signal) => silent(signal)
    phones = many(4, n => phone('a', n))
    const done = send('a')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(count('app')).toBe(4)
    await vi.advanceTimersByTimeAsync(25_000)
    await done
    expect(most).toBe(6)
  })
  it('nor does Apple keep a browser waiting', async () => {
    phones = many(30, n => phone('a', n))
    toApple = silent
    db.subs.mockResolvedValue({ data: many(4, n => browser('a', n)), error: null })
    const done = send('a')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(count('web')).toBe(4)
    await vi.advanceTimersByTimeAsync(25_000)
    await done
    expect(db.remove).not.toHaveBeenCalled()
  })
  it.each([['fails', async () => { throw new Error('x') }], ['never comes back', () => new Promise(() => {})]])('phones are sent to when the lookup of browsers %s', async (_, lookup) => {
    db.subs.mockImplementation(lookup as never)
    toApple = async () => new Response(null, { status: 410 })
    await run(['a'])
    expect(log).toEqual(['app a-p1'])
    expect(db.remove.mock.calls).toEqual([['device_tokens', ['a-p1']]])
  })
  it('browsers are sent to at once when the lookup of phones never comes back, and it is given up on after 5 seconds', async () => {
    db.rpc.mockImplementation((_, __, signal: AbortSignal) => silent(signal))
    const done = send('a')
    await vi.advanceTimersByTimeAsync(0)
    expect(log).toEqual(['web a/1'])
    await vi.advanceTimersByTimeAsync(5_000)
    await done
    expect(errors()).toContain('No notices for the app this time')
  })
})
