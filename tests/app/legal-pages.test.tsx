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
  it('both name the third way in, which the app has for accounts that already exist', () => {
    expect(readFileSync('ios-app/src/SignIn.tsx', 'utf8')).toContain('已經有信箱帳號的人可以用密碼登入')
    for (const page of [privacy, terms]) expect(page).toContain('已經有信箱帳號的人，也可以在 iPhone App 用信箱和密碼登入')
  })
  it('does not promise that deleting is over at once, as Apple may have to be asked again', () => {
    expect(privacy).toContain('確認後就會開始刪除')
    expect(privacy).not.toContain('立即生效')
  })
})

describe('what the privacy page says about notices on the iPhone', () => {
  it('names every column that is kept for a phone', () => {
    const table = /CREATE TABLE IF NOT EXISTS device_tokens \(([\s\S]*?)\n\);/.exec(readFileSync('supabase/migrations/0037_device_tokens.sql', 'utf8'))?.[1] ?? ''
    // The first three say whose phone it is
    expect([...table.matchAll(/^ {2}([a-z_]+) /gm)].map(m => m[1])).toEqual(['id', 'user_id', 'session_id', 'token', 'environment', 'app_version', 'saved_at'])
    expect(privacy).toContain('Apple 發給這支手機的裝置代碼、代碼屬於正式或測試環境、App 版本和儲存時間')
    expect(privacy).toContain('iPhone 的通知會經由 Apple 送出')
  })
  it('says that it goes with the account', () => {
    expect(privacy).toMatch(/推播訂閱[、與]裝置代碼[^。]*會被永久刪除/)
  })
})
