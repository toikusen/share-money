'use client'

import { useEffect } from 'react'
import { forgetLedgerView } from '@/lib/ledger-view'

/** On the list of ledgers: whichever is opened next starts with its own default day. */
export function ForgetLedgerView() {
  useEffect(forgetLedgerView, [])
  return null
}
