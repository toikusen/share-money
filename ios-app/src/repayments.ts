import { forgetRecorded } from '@/lib/submission'

/**
 * Asks whether the repayments that somebody sent in one ledger without an answer are
 * recorded. Their button does the same, but it is not there once nothing is left to pay,
 * and until it is known that ledger is not kept (keeping.ts). 記一筆 always asks by itself.
 */
export function askAboutRepayments(user: string, trip: string) {
  const start = `sent:settlement:${user}:${trip}:`
  for (const key of Object.keys(localStorage)) if (key.startsWith(start)) void forgetRecorded(key.slice('sent:'.length))
}
