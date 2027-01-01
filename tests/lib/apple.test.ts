import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// A stand-in for Apple on this machine, and for the database; nothing here ever reaches the real ones.
const { world } = vi.hoisted(() => ({ world: { admin: null as unknown, user: null as unknown, app: true } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => world.admin }))
vi.mock('@/lib/supabase/app-caller', () => ({ appCaller: () => world.app ? {} : undefined }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: world.user }, error: world.user ? null : { name: 'AuthSessionMissingError' } }), signOut: async () => ({}) } }),
}))
import { saveAppleGrantAction } from '@/lib/actions/apple'
import { deleteAccountAction } from '@/lib/actions/profile'
import { seal, unseal } from '@/lib/apple'

const CLIENT = 'com.tuyucheng.sharemoney'
const ME = 'user-1'
const PLAIN = 'r1.0.secret-refresh-token'
const CODE = 'c1.0.secret-code'
type Grant = { sub: string; client_id: string; user_id: string; sealed: string; missed_at: string | null }
type Asked = { path: string; form: Record<string, string> }
type Result = { data?: unknown; error: { code?: string; message?: string } | null }

let asked: Asked[]
let answer: (res: ServerResponse, path: string) => void
let keys: CryptoKeyPair
let pem: string
let grants: Grant[]
let profile: { display_name: string; deleted_at: string | null }
/** What was deleted or changed, in order */
let gone: string[]
/** Steps that go wrong, or something that happens in the middle of one */
let on: Record<string, () => Result | void>

const identity = (provider: string, id: string) => ({ provider, id, identity_id: `row-${id}`, user_id: ME })
const signsInWith = (...identities: object[]) => { world.user = { id: ME, aud: 'authenticated', identities } }
const reply = (status: number, body: unknown) => (res: ServerResponse) => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body)) }
const idToken = (claims: object) => `e30.${Buffer.from(JSON.stringify({ iss: 'https://appleid.apple.com', aud: CLIENT, sub: 'apple-1', ...claims })).toString('base64url')}.c2ln`
const tokens = (claims = {}) => ({ access_token: 'a', refresh_token: PLAIN, id_token: idToken(claims) })
const grantOf = async (sub = 'apple-1', token = PLAIN): Promise<Grant> => ({ sub, client_id: CLIENT, user_id: ME, sealed: await seal({ userId: ME, sub, clientId: CLIENT }, token), missed_at: null })
const logged = () => JSON.stringify(vi.mocked(console.error).mock.calls)

const apple = createServer((req, res) => {
  let raw = ''
  req.on('data', part => { raw += part }).on('end', () => {
    asked.push({ path: req.url!, form: Object.fromEntries(new URLSearchParams(raw)) })
    answer(res, req.url!)
  })
})
const realFetch = globalThis.fetch

const does = (step: string, normally: () => Result = () => ({ error: null })): Result => on[step]?.() ?? normally()
function database() {
  const withSignal = (result: () => Result) => { const made = Promise.resolve().then(result); return Object.assign(made, { abortSignal: () => made }) }
  const change = (step: string) => ({ eq: async () => does(step, () => { gone.push(step); return { error: null } }) })
  return {
    from: (table: string) => ({
      delete: () => change(table),
      update: () => ({ eq: async () => does(table, () => { gone.push(table); profile.deleted_at = 'now'; return { error: null } }) }),
      select: () => ({
        eq: () => table === 'profiles'
          ? { maybeSingle: async () => does('read profile', () => ({ data: profile, error: null })) }
          : withSignal(() => does('read grants', () => ({ data: grants.map(grant => ({ ...grant })), error: null }))),
      }),
    }),
    rpc: (name: string, args: Record<string, string>) => withSignal(() => does(name, () => {
      if (name === 'name_new_member') {
        const may = profile.display_name.startsWith('新成員 ')
        if (may) profile.display_name = args.p_name
        return { data: may, error: null }
      }
      if (args.p_sealed === null) { grants = grants.map(grant => grant.sub === args.p_sub ? { ...grant, missed_at: 'now' } : grant); return { error: null } }
      grants = [...grants.filter(grant => grant.sub !== args.p_sub), { sub: args.p_sub, client_id: args.p_client_id, user_id: args.p_user_id, sealed: args.p_sealed, missed_at: null }]
      return { error: null }
    })),
    auth: { admin: { deleteUser: async () => does('login', () => { gone.push('login'); grants = []; return { error: null } }) } },
  }
}

beforeAll(async () => {
  await new Promise<void>(ready => apple.listen(0, '127.0.0.1', ready))
  keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  pem = `-----BEGIN PRIVATE KEY-----\\n${Buffer.from(await crypto.subtle.exportKey('pkcs8', keys.privateKey)).toString('base64')}\\n-----END PRIVATE KEY-----`
})
afterAll(() => { apple.closeAllConnections(); apple.close() })
beforeEach(() => {
  asked = []; grants = []; gone = []; on = {}
  profile = { display_name: '新成員 user', deleted_at: null }
  answer = (res, path) => path === '/auth/token' ? reply(200, tokens())(res) : reply(200, '')(res)
  world.admin = database(); world.app = true
  signsInWith(identity('google', 'g-1'), identity('apple', 'apple-1'))
  vi.stubGlobal('fetch', (input: string, init: RequestInit) => {
    const url = new URL(input)
    if (url.origin !== 'https://appleid.apple.com') throw new Error(`Not for ${url.origin}`)
    return realFetch(`http://127.0.0.1:${(apple.address() as AddressInfo).port}${url.pathname}`, init)
  })
  for (const [name, value] of Object.entries({ APPLE_SIGNIN_TEAM_ID: 'TEAM123456', APPLE_SIGNIN_KEY_ID: 'KEY1234567', APPLE_SIGNIN_PRIVATE_KEY: pem, APPLE_TOKEN_KEY: Buffer.alloc(32, 7).toString('base64') })) vi.stubEnv(name, value)
  vi.spyOn(console, 'error').mockReset().mockImplementation(() => {})
})
afterEach(() => {
  for (const secret of [PLAIN, CODE, 'PRIVATE KEY', ...asked.map(a => a.form.client_secret)]) expect(logged()).not.toContain(secret)
  vi.unstubAllEnvs(); vi.restoreAllMocks()
})

/** Every way in which Apple does not confirm something */
const APPLE_FAILS: [string, () => void][] = [
  ['is too slow', () => { vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => { const c = new AbortController(); setTimeout(() => c.abort(new DOMException('slow', 'TimeoutError')), 30); return c.signal }); answer = () => {} }],
  ['hangs up', () => { answer = res => { res.destroy() } }],
  ['answers 500', () => { answer = reply(500, {}) }],
  ['answers 503 with a page', () => { answer = res => { res.writeHead(503).end('<html>') } }],
  ['answers 429', () => { answer = reply(429, {}) }],
  ['does not know the key', () => { answer = reply(400, { error: 'invalid_client' }) }],
  ['sends somewhere else', () => { answer = res => { res.writeHead(302, { location: '/auth/elsewhere' }).end() } }],
  ...['APPLE_SIGNIN_TEAM_ID', 'APPLE_SIGNIN_KEY_ID', 'APPLE_SIGNIN_PRIVATE_KEY', 'APPLE_TOKEN_KEY'].map((name): [string, () => void] => [`cannot be asked: no ${name}`, () => vi.stubEnv(name, '')]),
  ['cannot be asked: the key is broken', () => vi.stubEnv('APPLE_SIGNIN_PRIVATE_KEY', 'bm90IGEga2V5')],
  ['cannot be asked: another encryption key', () => vi.stubEnv('APPLE_TOKEN_KEY', Buffer.alloc(16, 7).toString('base64'))],
]

describe('keeping what revoking needs', () => {
  it('asks Apple as its documentation says, and keeps the token encrypted', async () => {
    expect(await saveAppleGrantAction(CODE)).toEqual({ success: true, kept: true, named: false })
    expect(asked).toEqual([{ path: '/auth/token', form: { client_id: CLIENT, client_secret: expect.any(String), grant_type: 'authorization_code', code: CODE } }])
    const [head, claims, signature] = asked[0].form.client_secret.split('.')
    const read = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString())
    expect(read(head)).toEqual({ alg: 'ES256', kid: 'KEY1234567' })
    expect(read(claims)).toEqual({ iss: 'TEAM123456', sub: CLIENT, aud: 'https://appleid.apple.com', iat: expect.any(Number), exp: read(claims).iat + 300 })
    expect(Math.abs(read(claims).iat - Date.now() / 1000)).toBeLessThan(5)
    expect(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, keys.publicKey, Buffer.from(signature, 'base64url'), Buffer.from(`${head}.${claims}`))).toBe(true)

    expect(grants).toEqual([{ sub: 'apple-1', client_id: CLIENT, missed_at: null, user_id: ME, sealed: expect.stringMatching(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{24,}$/) }])
    expect(await unseal({ userId: ME, sub: 'apple-1', clientId: CLIENT }, grants[0].sealed)).toBe(PLAIN)
  })
  it('Apple says yes with something that is no JSON and has the token in it: that is not in the log', async () => {
    answer = res => { res.writeHead(200).end(`secret-${PLAIN}`) }
    expect(await saveAppleGrantAction(CODE)).toMatchObject({ kept: false })
    expect(logged()).not.toContain('secret')
  })
  it.each(APPLE_FAILS)('Apple %s: the login stays fine, nothing is kept, the name is', async (_, fail) => {
    fail()
    expect(await saveAppleGrantAction(CODE, '小明')).toEqual({ success: true, kept: false, named: true })
    expect(grants).toEqual([])
    expect(console.error).toHaveBeenCalledOnce()
  })
  it.each([
    ['for another app', tokens({ aud: 'com.example.other' })],
    ['from somebody else', tokens({ iss: 'https://example.com' })],
    ['without a person', tokens({ sub: '' })],
    ['without a refresh token', { ...tokens(), refresh_token: undefined }],
    ['without an id_token', { refresh_token: PLAIN }],
    ['that cannot be read', { refresh_token: PLAIN, id_token: 'x.y.z' }],
    ['that is nothing', null],
  ])('an answer %s is not kept', async (_, body) => {
    answer = reply(200, body)
    expect(await saveAppleGrantAction(CODE)).toMatchObject({ success: true, kept: false })
    expect([grants, asked.length]).toEqual([[], 1])
  })
  it('of an Apple account that is not theirs: says so, and theirs is not noted as missed', async () => {
    grants = [await grantOf()]
    answer = reply(200, tokens({ sub: 'apple-2' }))
    expect(await saveAppleGrantAction(CODE)).toEqual({ success: true, kept: false, named: false, foreign: true })
    expect(grants).toEqual([expect.objectContaining({ sub: 'apple-1', missed_at: null })])
  })
  it('somebody without Apple: the same, also when Apple would not take the code any more', async () => {
    signsInWith(identity('google', 'apple-1'))
    answer = reply(400, { error: 'invalid_grant' })
    expect(await saveAppleGrantAction(CODE)).toEqual({ success: true, kept: false, named: false, foreign: true })
    expect([grants, asked]).toEqual([[], []])
  })
  it('Auth does not say how they sign in: not kept, and never called somebody else\'s', async () => {
    world.user = { id: ME }
    const said = await saveAppleGrantAction(CODE)
    expect([said, grants]).toEqual([expect.objectContaining({ kept: false }), []])
    expect(said).not.toHaveProperty('foreign')
  })
  it('the database fails: not kept, and the authorization is left alone', async () => {
    on.save_apple_grant = () => ({ error: { code: '57014', message: 'timeout' } })
    expect(await saveAppleGrantAction(CODE)).toMatchObject({ kept: false })
    expect(asked.map(a => a.path)).toEqual(['/auth/token'])
  })
  it('the account was deleted meanwhile: revoked right away, nobody could later', async () => {
    on.save_apple_grant = () => ({ error: { code: 'P0001', message: 'SIGNED_OUT' } })
    expect(await saveAppleGrantAction(CODE)).toMatchObject({ kept: false })
    expect(asked[1]).toMatchObject({ path: '/auth/revoke', form: { token: PLAIN } })
  })
  it('only the app, only when signed in, only with a code', async () => {
    for (const odd of ['', ' ', 'a b', 'x'.repeat(2001), null, 7, {}]) expect(await saveAppleGrantAction(odd as string)).toEqual({ error: expect.stringContaining('沒有變更') })
    world.app = false
    expect(await saveAppleGrantAction(CODE)).toEqual({ error: expect.stringContaining('沒有變更') })
    world.app = true; world.user = null
    expect(await saveAppleGrantAction(CODE, '小明')).toEqual({ error: expect.any(String) })
    expect([asked, grants, profile.display_name]).toEqual([[], [], '新成員 user'])
  })
  it('the name: only when there is one, and never over one that was chosen', async () => {
    for (const none of [undefined, null, '', '  ', 7]) expect(await saveAppleGrantAction(CODE, none as string)).toMatchObject({ named: false })
    profile.display_name = '小美'
    expect(await saveAppleGrantAction(CODE, '小明')).toMatchObject({ named: false })
    on.name_new_member = () => ({ data: null, error: { code: '57014' } })
    expect(await saveAppleGrantAction(CODE, '小明')).toEqual({ success: true, kept: true, named: false })
    expect(profile.display_name).toBe('小美')
  })
})

describe('encryption', () => {
  const owner = { userId: ME, sub: 'apple-1', clientId: CLIENT }
  it('never the same twice, and only for the one it was made for', async () => {
    const sealed = await seal(owner, PLAIN)
    expect(await seal(owner, PLAIN)).not.toBe(sealed)
    for (const other of [{ ...owner, userId: 'user-2' }, { ...owner, sub: 'apple-2' }, { ...owner, clientId: 'x' }]) await expect(unseal(other, sealed)).rejects.toThrow('another key')
    const last = sealed.at(-2) === 'A' ? 'B' : 'A'
    await expect(unseal(owner, `${sealed.slice(0, -2)}${last}${sealed.at(-1)}`)).rejects.toThrow('another key')
  })
})

const EVERYTHING = ['push_subscriptions', 'payment_accounts', 'profiles', 'login']
const KEPT = { error: expect.stringContaining('帳號沒有刪除'), apple: 'kept' }

describe('deleting the account', () => {
  beforeEach(async () => { grants = [await grantOf()] })

  it('revokes first, then deletes everything', async () => {
    answer = res => { expect(gone).toEqual([]); reply(200, '')(res) }
    expect(await deleteAccountAction()).toEqual({ success: true })
    expect(asked).toEqual([{ path: '/auth/revoke', form: { client_id: CLIENT, client_secret: expect.any(String), token: PLAIN, token_type_hint: 'refresh_token' } }])
    expect(gone).toEqual(EVERYTHING)
  })
  it('without Apple: as before, also with nothing set', async () => {
    signsInWith(identity('google', 'g-1'))
    for (const name of ['APPLE_SIGNIN_TEAM_ID', 'APPLE_SIGNIN_KEY_ID', 'APPLE_SIGNIN_PRIVATE_KEY', 'APPLE_TOKEN_KEY']) vi.stubEnv(name, '')
    grants = []
    expect(await deleteAccountAction()).toEqual({ success: true })
    expect([asked, gone]).toEqual([[], EVERYTHING])
    expect(console.error).not.toHaveBeenCalled()
  })

  it.each<[string, Result]>([['fails', { data: null, error: { code: '42P01' } }], ['answers oddly', { data: null, error: null }]])('without Apple, and the database %s: not now, and Apple is not the reason', async (_, odd) => {
    signsInWith(identity('google', 'g-1'))
    grants = []
    on['read grants'] = () => odd
    const said = await deleteAccountAction()
    expect(said).toEqual({ error: expect.stringMatching(/帳號沒有刪除。請稍後再試/) })
    expect(JSON.stringify(said)).not.toContain('Apple')
    expect([asked, gone]).toEqual([[], []])
    // An earlier try had got further: never says that nothing was deleted
    profile.deleted_at = 'then'
    expect(await deleteAccountAction()).toEqual({ error: expect.stringContaining('還沒有刪除完'), unsure: true })
    on = {}; profile.deleted_at = null
    expect(await deleteAccountAction()).toEqual({ success: true })
  })
  it('Apple is not linked any more, but something is kept: revoked like any other', async () => {
    signsInWith(identity('google', 'g-1'))
    answer = reply(500, {})
    expect(await deleteAccountAction()).toEqual(KEPT)
    expect(gone).toEqual([])
    answer = reply(200, '')
    expect(await deleteAccountAction()).toEqual({ success: true })
    expect(asked.at(-1)).toMatchObject({ path: '/auth/revoke', form: { token: PLAIN } })
  })
  it('stopped on the iPhone, signed in again, and that could not be kept: a 200 for the old one is not enough', async () => {
    answer = (res, path) => reply(path === '/auth/token' ? 503 : 200, {})(res)
    expect(await saveAppleGrantAction(CODE)).toEqual({ success: true, kept: false, named: false })
    expect(await deleteAccountAction()).toEqual(KEPT)
    expect(asked.at(-1)?.path).toBe('/auth/revoke')
    answer = (res, path) => path === '/auth/token' ? reply(200, tokens())(res) : reply(200, '')(res)
    expect(await saveAppleGrantAction(CODE)).toMatchObject({ kept: true })
    expect(await deleteAccountAction()).toEqual({ success: true })
  })
  it('and when not even that can be noted, the app has to send it again', async () => {
    on.save_apple_grant = () => ({ error: { code: '57014' } })
    expect(await saveAppleGrantAction(CODE)).toEqual({ success: true, kept: false, named: false, again: true })
  })
  it.each([[undefined, { unsure: true, apple: 'kept' }], [true, { success: true, appleLeft: true }]])('without Apple, and another device links it meanwhile (still wanted: %s)', async (anyway, said) => {
    grants = []
    signsInWith(identity('google', 'g-1'))
    on.profiles = () => { signsInWith(identity('google', 'g-1'), identity('apple', 'apple-1')); on = {} }
    expect(await deleteAccountAction(anyway)).toMatchObject(said)
    expect(gone.includes('login')).toBe(!!anyway)
  })
  it.each([['no answer', null], ['no word about how they sign in', { id: ME }]])('whether that is still so cannot be found out, %s: stops', async (_, odd) => {
    grants = []
    signsInWith(identity('google', 'g-1'))
    on.profiles = () => { world.user = odd; on = {} }
    expect(await deleteAccountAction()).toEqual({ error: expect.stringContaining('帳號還在'), unsure: true })
    expect(gone).not.toContain('login')
  })

  const UNREVOKED: [string, () => void | Promise<void>][] = [
    ...APPLE_FAILS.map(([name, fail]): [string, () => void] => [`Apple ${name}`, fail]),
    ['nothing was kept', () => { grants = [] }],
    ['it was encrypted with another key', () => vi.stubEnv('APPLE_TOKEN_KEY', Buffer.alloc(32, 8).toString('base64'))],
    ['what was kept is damaged', () => { grants[0].sealed = 'v1.x' }],
    ['the table cannot be read', () => { on['read grants'] = () => ({ data: null, error: { code: '57014' } }) }],
    ['the database answers oddly', () => { on['read grants'] = () => ({ data: null, error: null }) }],
    ['Auth does not say how they sign in', () => { world.user = { id: ME } }],
    ['one of two Apple accounts has nothing', () => signsInWith(identity('apple', 'apple-1'), identity('apple', 'apple-2'))],
  ]
  it.each(UNREVOKED)('%s: nothing is deleted, and it says so', async (_, fail) => {
    await fail()
    expect(await deleteAccountAction()).toEqual(KEPT)
    expect(gone).toEqual([])
    expect(console.error).toHaveBeenCalledOnce()
  })
  it.each(UNREVOKED)('%s, but the person wants it all the same: deleted, and told what is left', async (_, fail) => {
    await fail()
    expect(await deleteAccountAction(true)).toEqual({ success: true, appleLeft: true })
    expect(gone).toEqual(EVERYTHING)
  })
  it('all the same, and Apple answers this time: nothing is left', async () => {
    expect(await deleteAccountAction(true)).toEqual({ success: true })
    expect([asked.length, gone]).toEqual([1, EVERYTHING])
  })
  it('only a real yes counts', async () => {
    answer = reply(500, {})
    for (const odd of ['true', 1, {}, 'false', null]) expect(await deleteAccountAction(odd as boolean)).toEqual(KEPT)
    expect(gone).toEqual([])
  })
  it('two Apple accounts: both are revoked', async () => {
    signsInWith(identity('apple', 'apple-1'), identity('apple', 'apple-2'))
    grants.push(await grantOf('apple-2', 'second'))
    expect(await deleteAccountAction()).toEqual({ success: true })
    expect(asked.map(a => a.form.token).sort()).toEqual([PLAIN, 'second'])
  })

  it.each(EVERYTHING)('revoked, but deleting stops at %s: not done, and the next time finishes it', async step => {
    on[step] = () => ({ error: { message: 'x' } })
    expect(await deleteAccountAction()).toMatchObject({ error: expect.stringContaining('還沒有刪除完'), unsure: true })
    expect(grants).toHaveLength(1)
    on = {}
    expect(await deleteAccountAction()).toEqual({ success: true })
    expect([asked.length, gone.at(-1)]).toEqual([2, 'login'])
  })
  it('stopped halfway, and now Apple fails: never says that nothing was deleted', async () => {
    on.login = () => ({ error: { message: 'x' } })
    await deleteAccountAction()
    answer = reply(500, {})
    const halfway = { error: expect.stringContaining('還沒有刪除完'), unsure: true, apple: 'kept' }
    expect(await deleteAccountAction()).toEqual(halfway)
    on = { 'read profile': () => ({ data: null, error: { code: '57014' } }) }
    expect(await deleteAccountAction()).toEqual(halfway)
  })
  it('another device signs in meanwhile: the login stays until that one is revoked too', async () => {
    const late = { ...await grantOf('apple-1', 'late'), user_id: ME }
    on.payment_accounts = () => { grants = [late]; on = {} }
    expect(await deleteAccountAction()).toMatchObject({ unsure: true })
    expect(gone).not.toContain('login')
    expect(await deleteAccountAction()).toEqual({ success: true })
    expect(asked.map(a => a.form.token)).toEqual([PLAIN, 'late'])
  })
  it('that cannot be found out: stops, unless the person wants it all the same', async () => {
    const later = () => { let reads = 0; on['read grants'] = () => reads++ ? { data: null, error: { code: '57014' } } : undefined }
    later()
    expect(await deleteAccountAction()).toMatchObject({ unsure: true })
    expect(gone).not.toContain('login')
    later()
    expect(await deleteAccountAction(true)).toEqual({ success: true, appleLeft: true })
    expect(gone).toContain('login')
  })
})
