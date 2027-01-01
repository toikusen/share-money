/**
 * Publisher identity, in one place so the byline, the contact page and every
 * JSON-LD block stay in sync.
 */
export const SITE_NAME = 'ShareMoney'

/** Where people write to, on every page. Change it here. */
export const CONTACT_EMAIL = 'tuyucheng0407@gmail.com'

/** How soon reports are dealt with. Said in the app, on the contact page and in the terms: change it here. */
export const REPORTS_WITHIN = ' 24 小時內（含假日）'

export const SITE_AUTHOR = {
  name: 'Sei Tu',
  /** 一句話的身分說明，出現在文章署名與關於頁。 */
  role: 'ShareMoney 的開發者與維護者',
  email: CONTACT_EMAIL,
} as const
