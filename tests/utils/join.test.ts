import { describe, it, expect, vi } from 'vitest'
import { joinErrorMessage, joinView, peekOutcome } from '@/lib/utils/join'

const mom = { offline_id: 'm', member_name: '媽媽', expense_count: 3 }
const dad = { offline_id: 'd', member_name: '爸爸', expense_count: 0 }

describe('joinView', () => {
  it('keeps the plain join, without any message, when there is nobody to pick', () => {
    expect(joinView([])).toEqual({ kind: 'join', notice: null, canPick: false })
  })
  it('asks who you are when the ledger has 臨時成員', () => {
    expect(joinView([mom, dad])).toEqual({ kind: 'pick', notice: null, candidates: [mom, dad] })
  })
  it('confirms a pick before anything happens', () => {
    expect(joinView([mom, dad], 'd')).toEqual({ kind: 'confirm', candidate: dad })
  })
  it('「都不是」 is the plain join, with a way back', () => {
    expect(joinView([mom], 'new')).toEqual({ kind: 'join', notice: null, canPick: true })
  })
  it('says so and offers the rest when the pick was taken meanwhile', () => {
    for (const view of [joinView([dad], 'm'), joinView([dad], undefined, 'MEMBER_UNAVAILABLE')]) {
      expect(view).toMatchObject({ kind: 'pick', candidates: [dad] })
      expect(view).toHaveProperty('notice', expect.stringContaining('選走'))
    }
  })
  it('still says so when the last one was taken, and leaves the plain join', () => {
    for (const view of [joinView([], 'm'), joinView([], undefined, 'MEMBER_UNAVAILABLE')]) {
      expect(view).toEqual({ kind: 'join', notice: expect.stringContaining('選走'), canPick: false })
    }
  })
  it('never lands on the confirm page with an error', () => {
    expect(joinView([mom], 'm', 'REBIND_BLOCKED').kind).toBe('pick')
  })
})

describe('joinErrorMessage', () => {
  it('sends an undone pick to the creator', () => {
    expect(joinErrorMessage('REBIND_BLOCKED')).toContain('專屬連結')
  })
  it('never echoes an unknown code from the URL', () => {
    for (const code of ['JOIN_FAILED', '<b>call 0900</b>', 'toString']) {
      expect(joinErrorMessage(code)).toBe('剛剛沒有加入成功，請再試一次。')
    }
  })
})

describe('peekOutcome', () => {
  it('only a clean answer counts as ok; unknown failures never become a plain join', () => {
    expect(peekOutcome(null)).toBe('ok')
    expect(peekOutcome({ message: 'fetch failed' })).toBe('failed')
    expect(peekOutcome({ message: 'NOT_AUTHENTICATED', code: 'P0001' })).toBe('failed')
  })
  it('treats an unknown or malformed token as an invalid link', () => {
    expect(peekOutcome({ message: 'INVALID_TOKEN', code: 'P0001' })).toBe('invalid')
    expect(peekOutcome({ message: 'invalid input syntax for type uuid: "x"', code: '22P02' })).toBe('invalid')
  })
  it('keeps the old flow on a database without 0029, but not silently', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(peekOutcome({ message: 'Could not find the function', code: 'PGRST202' })).toBe('unsupported')
    expect(log).toHaveBeenCalledTimes(1)
    log.mockRestore()
  })
})
