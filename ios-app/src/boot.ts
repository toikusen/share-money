import { native } from './native'
import { createDevice } from './device'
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
export const permission = createPermission({ native, session, device })
