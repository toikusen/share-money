import { execFileSync } from 'node:child_process'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import ContactPage from '@/app/(public)/contact/page'
import PrivacyPage from '@/app/(public)/privacy/page'
import TermsPage from '@/app/(public)/terms/page'
import { CONTACT_EMAIL, REPORTS_WITHIN } from '@/lib/site'

describe('the address and the promise', () => {
  it.each([['contact', ContactPage], ['privacy', PrivacyPage], ['terms', TermsPage]])('%s: both are on it', (_, Page) => {
    const page = renderToStaticMarkup(<Page />)
    expect(page).toContain(`mailto:${CONTACT_EMAIL}`)
    expect(page).toContain(REPORTS_WITHIN.trim())
  })
  it('are written in one place only', () => {
    for (const text of [CONTACT_EMAIL, REPORTS_WITHIN.trim()]) {
      expect(execFileSync('git', ['grep', '-lF', text, '--', 'src', 'ios-app/src'], { encoding: 'utf8' }).trim()).toBe('src/lib/site.ts')
    }
  })
})
