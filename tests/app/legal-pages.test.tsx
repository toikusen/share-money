import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import PrivacyPage from '@/app/(public)/privacy/page'
import TermsPage from '@/app/(public)/terms/page'
import { REMOVE_FROM_APPLE } from '@/lib/utils/apple-left'

const textOf = (page: React.ReactElement) => renderToStaticMarkup(page).replace(/<[^>]+>/g, '')
const privacy = textOf(<PrivacyPage />)
const terms = textOf(<TermsPage />)

describe('what the privacy page and the terms say about signing in with Apple', () => {
  it('names what the app asks Apple for, and nothing else is asked', () => {
    const shell = readFileSync('ios-app/ios/App/App/ShellPlugin.swift', 'utf8')
    expect(shell.match(/requestedScopes = (.*)/)?.[1]).toBe('[.fullName, .email]')
    expect(privacy).toContain('Apple 給我們的使用者代碼、電子郵件地址和姓名')
    expect(privacy).toContain('只會拿到 Apple 產生的轉寄信箱')
  })
  it('says what is kept for Apple, and what happens to it when the account is deleted', () => {
    expect(privacy).toContain('加密保存一份 Apple 發的憑證')
    expect(privacy).toContain('先請 Apple 撤銷授權，再刪除帳號')
    expect(privacy).toContain(REMOVE_FROM_APPLE)
  })
  it('both name Google and Apple', () => {
    expect(privacy).toContain('不會取得或儲存你的 Google 或 Apple 密碼')
    expect(terms).toContain('iPhone App 也可以用 Apple 帳號登入')
  })
})
