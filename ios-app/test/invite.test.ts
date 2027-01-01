import { beforeEach, describe, expect, it, vi } from 'vitest'
import { invite, inviteIn } from '../src/invite'

const SITE = 'https://share.example', TOKEN = 'b0000000-0000-4000-8000-00000000000a'

describe('an invite link out of what was pasted', () => {
  it.each([
    [`${SITE}/join/${TOKEN}`, `/join/${TOKEN}`],
    [`  ${SITE}/claim/${TOKEN}/?x=1#y \n`, `/claim/${TOKEN}`],
    [`一起記帳吧：HTTPS://SHARE.EXAMPLE/join/${TOKEN}，快來`, `/join/${TOKEN}`],
    [`https://other.example/join/${TOKEN} ${SITE}/join/${TOKEN}`, `/join/${TOKEN}`],
  ])('%s', (text, path) => expect(inviteIn(text, SITE)).toBe(path))
  it.each([
    '', TOKEN, `/join/${TOKEN}`, `${SITE}/trips/${TOKEN}`, `${SITE}/join/invalid`, `${SITE}/join/${TOKEN}0`, `${SITE}/x/join/${TOKEN}`,
    `http://share.example/join/${TOKEN}`, `https://share.example.evil.test/join/${TOKEN}`, `https://share.example@evil.test/join/${TOKEN}`, `https://share.example:8443/join/${TOKEN}`, 'https://',
  ])('none in %j', text => expect(inviteIn(text, SITE)).toBeNull())
})

describe('a link that worked after its page was left', () => {
  const path = (digit: string) => `/claim/${`${digit}0000000-0000-4000-8000-000000000000`}`
  const kept = new Map<string, string>()
  beforeEach(() => {
    kept.clear()
    vi.stubGlobal('__SITE__', SITE)
    vi.stubGlobal('localStorage', { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value) }, removeItem: (key: string) => { kept.delete(key) } })
  })
  it.each([
    ['goes, with the words around it', `一起記帳：${SITE}${path('a')}`, ''],
    ['leaves the one that was pasted since', `${SITE}${path('b')}`, `${SITE}${path('b')}`],
    ['leaves what is no link yet', 'https:', 'https:'],
  ])('%s', (_, text, left) => {
    const heard: string[] = []
    const stop = invite.onUsed(used => { heard.push(used) })
    invite.keep(text, 'hua')
    invite.used(path('a'))
    expect(invite.get()).toBe(left)
    stop()
    invite.used(path('a'))
    expect(heard).toEqual([path('a')])
  })
})
