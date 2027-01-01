import { accessError, type AccessError } from '@/lib/utils/access'

type DbError = { message: string; code?: string; details?: string | null }

/** The fields that the database refuses words in (0039) */
const TEXT_FIELDS: Record<string, string> = { name: '「名稱」', ledger: '「帳本名稱」', title: '「費用名稱」', note: '「備註」' }

/** What to say when the filter refused a text, or null when it was something else. */
function refusedText({ details }: DbError): string | null {
  const field = /^TEXT_REFUSED:(\w+)$/.exec(details ?? '')?.[1]
  return field ? `${TEXT_FIELDS[field] ?? '文字'}裡有不適合的文字，這次沒有存。請換個寫法；如果是誤擋，請從「聯絡我們」告訴我們。` : null
}

/**
 * Whether an error came from the database itself, so that the write was rolled
 * back for certain. Without a code (no connection, a gateway's 5xx), or with one
 * about the connection, it may have gone through.
 */
export function isRefusal({ code = '' }: { code?: string }): boolean {
  return /^(?!08|57P)[0-9A-Z]{5}$/.test(code) || /^PGRST[1-9]\d\d$/.test(code)
}

/** The answer for a failed write: `text` when it was refused, otherwise nobody knows. */
export function writeError(error: DbError, text: string): { error: string; unsure?: true } | AccessError {
  const access = accessError(error)
  if (access) return access
  if (isRefusal(error)) return { error: refusedText(error) ?? text }
  console.error('Unknown outcome of a write', error.code, error.message)
  return { error: UNSURE, unsure: true }
}

export const UNSURE = '不確定有沒有記到，請先重新整理看看。'
