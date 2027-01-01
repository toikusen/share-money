import { native } from './native'
import { deletion } from './deletion'
import { createDevice } from './device'
import { createKeeping } from './keeping'
import { createPermission } from './permission'
import { createSession } from './session'
import { write } from '@/lib/write'

export const askAuth = (path: string, init: RequestInit): Promise<Response> =>
  fetch(`${__AUTH__}/auth/v1${path}`, { ...init, credentials: 'omit', cache: 'no-store', headers: { apikey: __KEY__, 'content-type': 'application/json', ...init.headers } })

export const session = createSession({
  store: {
    read: async key => (await native.read({ key })).value,
    write: (key, value) => native.write({ key, value }),
    erase: key => native.erase({ key }),
  },
  ask: askAuth,
  // The login is no longer the app's by now, so this goes out with its own token.
  async leave(login) {
    const token = device.token()
    if (!token) return false
    const body = new FormData()
    body.set('$name', 'forgetDevice')
    body.set('$args', JSON.stringify([token]))
    const response = await fetch(`${__SITE__}/api/write`, { method: 'POST', body, credentials: 'omit', headers: { 'x-write': '1', authorization: `Bearer ${login.access}` } })
    return response.ok
  },
})

const PHONE_OF = 'phone-of'
export const device = createDevice({
  native,
  save: value => write('saveDevice', value) as Promise<{ success: true } | { error: string }>,
  memory: {
    get: () => localStorage.getItem(PHONE_OF),
    set: login => { if (login) localStorage.setItem(PHONE_OF, login); else localStorage.removeItem(PHONE_OF) },
  },
})
const DOUBT = 'kept-doubt'
export const keeping = createKeeping({
  session,
  files: {
    names: async () => (await native.keptNames()).names,
    read: async name => (await native.readKept({ name })).value,
    write: (name, value) => native.writeKept({ name, value }),
    erase: name => native.eraseKept(name ? { name } : {}),
  },
  epochs: { read: async () => (await native.read({ key: 'kept-epoch' })).value, write: value => native.write({ key: 'kept-epoch', value }) },
  doubt: {
    get: () => localStorage.getItem(DOUBT) !== null,
    set: on => { if (on) localStorage.setItem(DOUBT, '1'); else localStorage.removeItem(DOUBT) },
  },
  deleting: () => deletion.get() !== null,
  forms: () => Object.keys(localStorage).filter(key => key.startsWith('sent:')).map(key => [key, localStorage.getItem(key) ?? '']),
})
export const permission = createPermission({ native, session, device })
