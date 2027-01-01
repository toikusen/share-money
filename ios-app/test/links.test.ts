import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { write } from '@/lib/write'
import { invite } from '../src/invite'
import { createLinks } from '../src/links'
import type { State } from '../src/session'
import { createVisits } from '../src/visits'

const SITE = 'https://share.example', TOKEN = 'b0000000-0000-4000-8000-00000000000a', OTHER = 'c0000000-0000-4000-8000-00000000000b'
const JOIN = `/join/${TOKEN}`, CLAIM = `/claim/${OTHER}`

let phone: Map<string, string>, state: State, page: string, filling: boolean, writing: boolean, signInShown: boolean
let listeners: (() => void)[], visits: ReturnType<typeof createVisits>, links: ReturnType<typeof createLinks>
const open = vi.fn((path: string) => { page = path }), refresh = vi.fn(), startOver = vi.fn(() => { page = '/trips' })

/** Starts the app. What is on the phone stays, what is in memory does not. */
function start() {
  listeners = []; state = { phase: 'starting', user: null }; page = '/trips'; filling = writing = signInShown = false
  const session = { getState: () => state, subscribe: (listener: () => void) => { listeners.push(listener); return () => {} } }
  // The sign-in page is a window too, and there until React has drawn what comes after it.
  visits = createVisits({ session, busy: () => filling || signInShown || writing, here: () => page, open, refresh })
  links = createLinks({ session, visits, invite, site: SITE, startOver })
}
function become(phase: State['phase'], user: string | null) {
  state = { phase, user }
  listeners.forEach(listener => listener())
  signInShown = phase === 'signedOut' || phase === 'expired'
  if (phase === 'signedIn') links.entered()
}
const tap = (path = JOIN) => links.arrived({ url: SITE + path })
const field = () => invite.get()

beforeEach(() => {
  vi.clearAllMocks()
  phone = new Map()
  vi.stubGlobal('__SITE__', SITE)
  vi.stubGlobal('localStorage', { getItem: (key: string) => phone.get(key) ?? null, setItem: (key: string, value: string) => { phone.set(key, value) }, removeItem: (key: string) => { phone.delete(key) } })
  start()
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('somebody is signed in', () => {
  it('the page of the invite opens at once, and the link stays until it worked', () => {
    become('signedIn', 'hua')
    tap()
    expect(open.mock.calls).toEqual([[JOIN]])
    expect(field()).toBe(SITE + JOIN)
    expect(links.getState()).toBe(false)
  })
  it('the same link again changes nothing', () => {
    become('signedIn', 'hua')
    tap()
    tap()
    expect([open.mock.calls.length, page, visits.getState()]).toEqual([1, JOIN, null])
  })
  it('only offered while something is being filled in, and still in the field when a notice takes its place', () => {
    become('signedIn', 'hua')
    filling = true
    tap()
    expect(open).not.toHaveBeenCalled()
    expect(visits.getState()).toMatchObject({ path: JOIN, text: '有一條邀請連結' })
    visits.arrived('/trips/a', '有一則通知')
    expect(visits.getState()).toMatchObject({ path: '/trips/a' })
    expect(field()).toBe(SITE + JOIN)
  })
  it('only offered while an answer is awaited, too', () => {
    become('signedIn', 'hua')
    writing = true
    tap()
    expect([open.mock.calls.length, visits.getState()?.path]).toEqual([0, JOIN])
  })
  it.each([
    `https://other.example${JOIN}`, `http://share.example${JOIN}`, `${SITE}/join/invalid`, `${SITE}/trips/${TOKEN}`, `${SITE}${JOIN}0`,
    `https://other.example/?x=${SITE}${JOIN}`, 'com.example.google:/oauth?code=x', `com.example.google:/oauth2callback?x=${SITE}${JOIN}`, `see ${SITE}${JOIN}`, '',
  ])('nothing happens with %j', url => {
    become('signedIn', 'hua')
    links.arrived({ url })
    expect([open.mock.calls.length, visits.getState(), links.getState(), phone.size]).toEqual([0, null, false, 0])
  })
  it('what came along with the link is not kept', () => {
    become('signedIn', 'hua')
    links.arrived({ url: `${SITE}${JOIN}?fbclid=x#y` })
    expect(field()).toBe(SITE + JOIN)
  })
})

describe('the login is not read yet', () => {
  it.each<State['phase']>(['starting', 'locked'])('waits while %s, then opens once', phase => {
    become(phase, null)
    tap()
    expect([open.mock.calls.length, links.getState()]).toEqual([0, true])
    become('signedIn', 'hua')
    become('signedIn', 'hua')
    expect(open.mock.calls).toEqual([[JOIN]])
    expect(field()).toBe(SITE + JOIN)
  })
  it('turns out to be theirs: nobody else gets it', () => {
    tap()
    become('signedIn', 'hua')
    become('expired', 'hua')
    become('signedIn', 'mei')
    expect([open.mock.calls.length, field()]).toEqual([1, ''])
  })
  it('nobody is signed in: for whoever signs in next', () => {
    tap()
    become('signedOut', null)
    expect(links.getState()).toBe(true)
    become('signedIn', 'mei')
    expect(open.mock.calls).toEqual([[JOIN]])
  })
})

describe('nobody is signed in', () => {
  beforeEach(() => become('signedOut', null))

  it('opens after signing in, only once the sign-in page is gone', () => {
    const heard = vi.fn()
    links.subscribe(heard)
    tap()
    expect([links.getState(), heard.mock.calls.length]).toEqual([true, 1])
    // What session.ts says first, with the sign-in page still on the screen
    state = { phase: 'signedIn', user: 'hua' }
    listeners.forEach(listener => listener())
    expect([open.mock.calls.length, visits.getState()]).toEqual([0, null])
    signInShown = false
    links.entered()
    links.entered()
    expect(open.mock.calls).toEqual([[JOIN]])
    expect([links.getState(), heard.mock.calls.length]).toEqual([false, 2])
  })
  it('a link that comes in between waits for that as well', () => {
    state = { phase: 'signedIn', user: 'hua' }
    listeners.forEach(listener => listener())
    tap()
    expect([open.mock.calls.length, visits.getState()]).toEqual([0, null])
    signInShown = false
    links.entered()
    expect(open.mock.calls).toEqual([[JOIN]])
  })
  it('is theirs as soon as they are signed in, even if that ends before it could open', () => {
    tap()
    for (const [phase, user] of [['signedIn', 'hua'], ['expired', 'hua']] as const) {
      state = { phase, user }
      listeners.forEach(listener => listener())
    }
    become('signedIn', 'mei')
    expect([open.mock.calls.length, field()]).toEqual([0, ''])
  })
  it('the last one of several', () => {
    tap()
    tap(CLAIM)
    become('signedIn', 'hua')
    expect(open.mock.calls).toEqual([[CLAIM]])
  })
  it('belongs to whoever opened it from then on', () => {
    tap()
    become('signedIn', 'hua')
    become('expired', 'hua')
    become('signedIn', 'mei')
    expect([open.mock.calls.length, field()]).toEqual([1, ''])
  })
  it('the app was ended: it is only in the field, for whoever signs in next', () => {
    tap()
    start()
    become('signedOut', null)
    expect(links.getState()).toBe(false)
    become('signedIn', 'hua')
    expect([open.mock.calls.length, field()]).toEqual([0, SITE + JOIN])
    start()
    become('signedOut', null)
    become('signedIn', 'mei')
    expect(field()).toBe('')
  })
})

describe('the login has just ended', () => {
  beforeEach(() => { become('signedIn', 'hua'); become('expired', 'hua') })

  it('opens when the same person is back', () => {
    tap()
    expect(links.getState()).toBe(true)
    become('signedIn', 'hua')
    expect(open.mock.calls).toEqual([[JOIN]])
    expect(startOver).not.toHaveBeenCalled()
  })
  it('one that comes while the sign-in page is still there waits until it is gone, this time too', () => {
    state = { phase: 'signedIn', user: 'hua' }
    listeners.forEach(listener => listener())
    tap()
    expect([open.mock.calls.length, visits.getState()]).toEqual([0, null])
    signInShown = false
    links.entered()
    expect(open.mock.calls).toEqual([[JOIN]])
  })
  it('is only offered when they were filling something in', () => {
    tap()
    filling = true
    become('signedIn', 'hua')
    expect([open.mock.calls.length, visits.getState()?.path]).toEqual([0, JOIN])
  })
  it('somebody else signs in: gone, from the field too', () => {
    tap()
    become('signedIn', 'mei')
    expect([open.mock.calls.length, visits.getState(), links.getState(), field()]).toEqual([0, null, false, ''])
    become('expired', 'mei')
    become('signedIn', 'hua')
    expect(open).not.toHaveBeenCalled()
  })
  it('the same after the app was ended', () => {
    tap()
    start()
    become('signedOut', null)
    become('signedIn', 'mei')
    expect([open.mock.calls.length, field()]).toEqual([0, ''])
  })
  it('after the app was ended the same person still has it in the field', () => {
    tap()
    start()
    become('signedOut', null)
    become('signedIn', 'hua')
    expect([open.mock.calls.length, field()]).toEqual([0, SITE + JOIN])
  })
  it('signing out takes it along', () => {
    tap()
    invite.drop()
    become('signedOut', null)
    expect(links.getState()).toBe(false)
    become('signedIn', 'hua')
    expect([open.mock.calls.length, field()]).toEqual([0, ''])
  })
})

it('a page of an invite that was open is left when somebody else signs in, before anything is shown', () => {
  become('signedIn', 'hua')
  tap()
  become('expired', 'hua')
  become('signedIn', 'mei')
  expect([startOver.mock.calls.length, page]).toEqual([1, '/trips'])
})
it('what was pasted is not for somebody else either, also after the app was ended', () => {
  become('signedIn', 'hua')
  invite.keep(`一起記帳：${SITE}${JOIN}`, 'hua')
  start()
  become('signedIn', 'hua')
  expect(field()).toBe(`一起記帳：${SITE}${JOIN}`)
  start()
  become('signedOut', null)
  become('signedIn', 'mei')
  expect(field()).toBe('')
})
it('when only half of the next one can be kept, the one from before does not get a new owner', () => {
  become('signedIn', 'hua')
  tap()
  start()
  become('signedOut', null)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const { setItem } = localStorage
  localStorage.setItem = (key, value) => { if (key === 'invite') throw new Error('full'); setItem(key, value) }
  tap(CLAIM)
  start()
  become('signedOut', null)
  become('signedIn', 'mei')
  expect(field()).toBe('')
})
it('without knowing whose it is, it is nobody\'s', () => {
  phone.set('invite', SITE + JOIN)
  become('signedIn', 'hua')
  expect(field()).toBe('')
})
it('the field on the screen takes the new link, unless something else is in it', () => {
  become('signedIn', 'hua')
  let shown = ''
  const stop = invite.onKept((before, text) => { if (shown === before) shown = text })
  tap()
  expect(shown).toBe(SITE + JOIN)
  shown = '打到一半'
  tap(CLAIM)
  expect(shown).toBe('打到一半')
  stop()
  shown = field()
  tap()
  expect(shown).toBe(SITE + CLAIM)
})

describe('the number of an invite gets into no log', () => {
  const said: string[] = []
  const broken = () => { throw new Error(`no room for ${SITE}${JOIN}`) }
  const text = (part: unknown): string => part instanceof Error ? `${part.stack}${part.cause}` : typeof part === 'string' ? part : JSON.stringify(part)
  beforeEach(() => {
    said.length = 0
    for (const level of ['log', 'info', 'debug', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...parts) => { said.push(parts.map(text).join(' ')) })
  })

  it('when the phone cannot keep it, and it still opens', () => {
    become('signedIn', 'hua')
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: broken, removeItem: () => {} })
    expect(() => tap()).not.toThrow()
    expect(open.mock.calls).toEqual([[JOIN]])
    expect(said).toEqual(['The invite could not be kept'])
  })
  it('when joining fails', async () => {
    vi.stubGlobal('navigator', { onLine: true })
    for (const fail of [broken, () => new Response(`${JOIN} failed`, { status: 500 }), () => new Response(JOIN)]) {
      vi.stubGlobal('fetch', async () => fail())
      for (const name of ['joinTrip', 'claimMember'] as const) expect(JSON.stringify(await write(name, TOKEN, null))).not.toContain(TOKEN)
    }
    expect(said.join()).not.toContain(TOKEN)
  })
  it('and the Swift half writes none', () => {
    const app = path.resolve(import.meta.dirname, '../ios/App/App')
    for (const file of ['App.swift', 'AppDelegate.swift', 'SceneDelegate.swift', 'ShellPlugin.swift', 'ShellViewController.swift']) {
      expect(readFileSync(path.join(app, file), 'utf8'), file).not.toMatch(/\b(print|debugPrint|dump|NSLog|os_log|Logger|CAPLog)\b/)
    }
    expect(JSON.parse(readFileSync(path.join(app, 'capacitor.config.json'), 'utf8')).loggingBehavior).toBe('none')
  })
})
