import { describe, expect, it } from 'vitest'
import { inviteIn } from '../src/invite'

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
