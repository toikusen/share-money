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

describe('what the privacy page says about the phone', () => {
  it('has the numbers of the app: how many ledgers are kept, and for how long', () => {
    const keeping = readFileSync('ios-app/src/keeping.ts', 'utf8')
    const most = /MOST_LEDGERS = (\d+)/.exec(keeping)?.[1], days = /KEPT_FOR_MS = (\d+) \* 24 \* 60 \* 60_000/.exec(keeping)?.[1]
    expect(most && days).toBeTruthy()
    expect(privacy).toContain(`最近打開的 ${most} 本帳本`)
    expect(privacy).toContain(`最多看 ${days} 天`)
    expect(privacy).toContain(`最多還可能看到 ${days} 天`)
  })
  it('has the number of the database: how long the quoted text of a report stays', () => {
    const days = /closed_at < now\(\) - interval '(\d+) days'/.exec(readFileSync('supabase/migrations/0039_user_content.sql', 'utf8'))?.[1]
    expect(days).toBeTruthy()
    expect(privacy).toContain(`檢舉處理完滿 ${days} 天後`)
  })
  it('names what is kept for notices, and that it goes with the account', () => {
    expect(privacy).toContain('Apple 給這支手機的推播代碼、App 版本和儲存時間')
    expect(privacy).toContain('推播訂閱、手機識別碼和你的封鎖名單會被永久刪除')
  })
})
