import { accessError, type AccessError } from '@/lib/utils/access'

type DbError = { message: string; code?: string }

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
  if (isRefusal(error)) return { error: text }
  console.error('Unknown outcome of a write', error.code, error.message)
  return { error: UNSURE, unsure: true }
}

export const UNSURE = '不確定有沒有記到，請先重新整理看看。'
