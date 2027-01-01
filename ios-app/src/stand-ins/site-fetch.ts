import { session } from '@app/boot'
import { deletion } from '@app/deletion'
import { forgetOtherPages, writeBegins } from './app-update'
import { NO_ANSWER, SIGN_IN } from '@/lib/utils/access'

const UPDATE_APP = '這個版本的 App 太舊了，沒有送出。請更新 App 後再試一次。'
/** Read like a refusal of the server: nothing was sent, so nothing can have been saved. */
const notSent = (access: 'login' | 'unknown') => Response.json({ result: { error: access === 'login' ? SIGN_IN : NO_ANSWER, access } })

const stopped = (signal?: AbortSignal | null) => new Promise<never>((_, fail) => {
  const stop = () => fail(new DOMException('Given up', 'AbortError'))
  if (signal?.aborted) stop()
  signal?.addEventListener('abort', stop, { once: true })
})

/**
 * The website's server with the token of whoever is signed in; never cookies.
 * The renewal of a token counts towards the time limit of the caller, and once
 * that is over nothing is sent any more.
 */
export async function siteFetch(path: string, init: RequestInit): Promise<Response> {
  if (init.method !== 'POST') return ask(path, init)
  writeBegins()
  try { return await ask(path, init) } finally { forgetOtherPages() }
}

async function ask(path: string, init: RequestInit): Promise<Response> {
  const writes = init.method === 'POST'
  /** Who asks. Somebody else may sign in before the answer is here. */
  const mine = session.id()
  const send = async (token: string) => {
    if (init.signal?.aborted) throw new DOMException('Given up', 'AbortError')
    // From here on nobody knows. Not earlier: without a token nothing was sent, and the account is still there.
    if (init.body instanceof FormData && init.body.get('$name') === 'deleteAccount') { deletion.set('sent'); deletion.setTried(true) }
    return fetch(__SITE__ + path, { ...init, credentials: 'omit', headers: { ...init.headers, authorization: `Bearer ${token}` } })
  }
  const token = await Promise.race([session.token(undefined, mine), stopped(init.signal)])
  if (typeof token !== 'string') return writes ? notSent(token.access) : Response.json({ result: { error: '', access: token.access } }, { status: token.access === 'login' ? 401 : 503 })
  const response = await send(token)
  if (writes) {
    if (response.status === 404) return Response.json({ result: { error: UPDATE_APP } })
    // Refused although the token looked good: the login may have been ended elsewhere.
    if (response.ok) void response.clone().json().then(({ result }) => { if (result?.access === 'login') void session.token(token, mine) }).catch(() => {})
    return response
  }
  if (response.status !== 401) return response
  const next = await Promise.race([session.token(token, mine), stopped(init.signal)])
  return typeof next === 'string' ? send(next) : response
}
