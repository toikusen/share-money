import { describe, expect, it } from 'vitest'
import { writeError } from '@/lib/utils/rpc-outcome'
import { mapRpcError } from '@/lib/utils/rpc-error'

/** As PostgREST passes on what 0039 raises */
const refused = (field: string) => ({ code: 'P0001', message: '名稱裡有不適合的文字，這次沒有存。請換個寫法。', details: `TEXT_REFUSED:${field}`, hint: null })

describe('a text that the filter refused', () => {
  it.each([['name', '名稱'], ['ledger', '帳本名稱'], ['title', '費用名稱'], ['note', '備註']])('%s: says which field, whatever the form would have said', (field, label) => {
    const reply = writeError(refused(field), '更新失敗，請稍後再試')
    expect(reply).toEqual({ error: expect.stringMatching(new RegExp(`^「${label}」裡有`)) })
    expect(reply.error).not.toMatch(/TEXT_REFUSED|[A-Z]_[A-Z]/)
  })
  it('a field from a later migration: still no code', () => {
    expect(writeError(refused('motto'), 'x').error).toMatch(/^文字裡有不適合/)
  })
  it('the same words without the mark are like any other error', () => {
    expect(writeError({ code: 'P0001', message: 'NOT_MEMBER' }, '你不是此帳本成員')).toEqual({ error: '你不是此帳本成員' })
  })
  // The website from before 0039 shows the message of an error it does not know
  it('the website of before shows words, not a code', () => {
    expect(mapRpcError(refused('title'))).toBe(refused('title').message)
  })
})
