import { native } from '@app/native'

/** 記一筆 and the repayments. A new ledger is sent the same way, and its page opens instead. */
const COUNTS = /^(expense|settlement):/
/** A form that was closed and sent again may be answered twice. */
const told = new Set<string>()

/** Felt once for each that is recorded. Nobody waits for it, and nothing comes of it when it fails. */
export function recorded(storageKey: string, id: string): void {
  if (!COUNTS.test(storageKey) || told.has(id)) return
  told.add(id)
  Promise.resolve().then(() => native.vibrate()).catch(() => {})
}
