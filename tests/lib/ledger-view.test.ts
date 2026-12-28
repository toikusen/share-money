import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { forgetLedgerView, readLedgerView, saveLedgerView, type LedgerView } from '@/lib/ledger-view'

const view = (day: string): LedgerView => ({ tripId: 't1', today: '2026-06-12', day, open: [day], tab: 'all', rail: null })
const stored = new Map<string, string>()
let full = false

beforeEach(() => {
  stored.clear()
  full = false
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { if (full) throw new Error('QuotaExceededError'); stored.set(key, value) },
    removeItem: (key: string) => { stored.delete(key) },
  })
})
afterEach(() => { forgetLedgerView(); vi.unstubAllGlobals() })

it('storage that can be read but not written: the day just picked still counts', () => {
  full = true
  saveLedgerView(view('2026-06-11'))
  expect(readLedgerView('t1')?.day).toBe('2026-06-11')
})

it('storage that fills up later does not bring back an older day', () => {
  saveLedgerView(view('2026-06-10'))
  full = true
  saveLedgerView(view('2026-06-11'))
  expect(readLedgerView('t1')?.day).toBe('2026-06-11')
  full = false
  saveLedgerView(view('2026-06-12'))
  expect(JSON.parse(stored.get('ledger-view')!).day).toBe('2026-06-12')
  forgetLedgerView()
  expect(readLedgerView('t1')).toBeNull()
})
