'use client'

import { useEffect, useRef, useState } from 'react'
import { NO_CONNECTION, useShowDone } from '@/lib/use-write'
import { recorded } from '@/lib/recorded'
import { sendingForm } from '@/lib/unsent'
import { stillHere } from '@/lib/still-here'
import { UNSURE } from '@/lib/utils/rpc-outcome'
import { isTrouble, write, type Trouble } from '@/lib/write'

/** A form that was sent without a certain answer. `mixed`: with different content each time. */
export type Kept<Values> = { id: string; sent: Values; mixed?: boolean }

const PREFIX = 'sent:'
const memory = new Map<string, string>()

export function readKept<Values>(key: string): Kept<Values> | null {
  let raw = memory.get(key)
  try { raw = sessionStorage.getItem(PREFIX + key) ?? raw } catch { /* storage refused: this page only */ }
  try { return raw ? JSON.parse(raw) : null } catch { return null }
}

export function keep<Values>(key: string, kept: Kept<Values>) {
  const raw = JSON.stringify(kept)
  memory.set(key, raw)
  try { sessionStorage.setItem(PREFIX + key, raw) } catch { /* as above */ }
}

/** Only what is still the same: the form may have been changed and sent again, or another one started. */
export function forget(key: string, kept: Kept<unknown>) {
  if (JSON.stringify(readKept(key)) !== JSON.stringify(kept)) return
  memory.delete(key)
  try { sessionStorage.removeItem(PREFIX + key) } catch { /* as above */ }
}

export const EARLIER = `先前送出的那次${UNSURE}`
const NOT_YET = '目前還沒有記到。可以再按一次送出，不會重複記。'
const SIGN_IN_TO_SEE = '登入已經失效，還不知道有沒有記到。請重新登入後再看。'
const RECORDED_BEFORE_EDIT = '先前送出的已經記到了，後來改的沒有存。請關閉後，從清單看那一筆。'
const RECORDED_ONE = '已經記到一筆，但不確定是改之前還是改之後的內容。請關閉後，從清單看那一筆。'

/**
 * One filled-in form, recorded at most once: its number is kept with what was
 * sent before anything goes out, and stays the same until the outcome is known,
 * also when the form is closed or the page reloaded in between.
 */
export function useSubmission<Values>(
  { storageKey, send, onDone, leave }: {
    storageKey: string
    send: (id: string, values: Values) => Promise<object>
    onDone: () => void
    /** Goes to another page with the answer, instead of showing the outcome on this one. Not when this one was left. */
    leave?: (reply: object) => void
  },
) {
  const [restored] = useState(() => readKept<Values>(storageKey))
  const kept = useRef(restored)
  const id = useRef(restored?.id ?? '')
  const sending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [trouble, setTrouble] = useState<Trouble | null>(restored && { error: EARLIER, unsure: true })
  const { showDone, showing } = useShowDone()

  /** The next one sent is another form, with the same content or not. */
  function startOver() {
    settle()
    id.current = ''
    setTrouble(null)
  }

  function settle() {
    if (kept.current) forget(storageKey, kept.current)
    kept.current = null
  }

  async function submit(values: Values, edited: boolean) {
    if (sending.current) return
    sending.current = true
    setBusy(true)
    setTrouble(null)
    id.current ||= crypto.randomUUID()
    const before = kept.current
    // Untouched: exactly what was sent, even if members or the clock changed.
    const sent = before && !edited ? before.sent : values
    kept.current = { id: id.current, sent, mixed: before !== null && (before.mixed || edited) }
    keep(storageKey, kept.current)
    const notSent = sendingForm()
    const here = stillHere()

    const reply: object = await send(id.current, sent)
    if (isTrouble(reply)) notSent()
    if (!isTrouble(reply)) {
      settle()
      recorded(storageKey, id.current)
      if (!leave) await showDone(onDone)
      else if (here()) leave(reply)
      else await showDone(() => {})
    } else if ('changed' in reply) {
      settle()
      if ('gone' in reply) id.current = ''
      // The recorded one belongs in the list behind the form.
      if (!leave) await showDone(() => {}, 'notSaved')
      setTrouble(reply)
    } else if (reply.unsure) {
      setTrouble(reply)
    } else if (before) {
      // Only this attempt is known to have failed.
      setTrouble({ error: `${reply.error}${EARLIER}`, unsure: true })
    } else {
      settle()
      setTrouble(reply)
    }
    sending.current = false
    setBusy(false)
  }

  /** 「重新整理」: asks about this very form instead of leaving the user to compare. */
  async function refresh(edited: boolean): Promise<Trouble | null> {
    if (!kept.current) return null
    const reply = await write('wasRecorded', id.current)
    if (!('recorded' in reply)) return { error: 'access' in reply && reply.access === 'login' ? SIGN_IN_TO_SEE : NO_CONNECTION, unsure: true }
    if (!reply.recorded) return { error: NOT_YET, unsure: true }
    const { mixed } = kept.current
    settle()
    if (!mixed && !edited) {
      recorded(storageKey, id.current)
      await showDone(onDone)
      return null
    }
    await showDone(() => {}, 'notSaved')
    return { error: mixed ? RECORDED_ONE : RECORDED_BEFORE_EDIT }
  }

  return { restored, submit, refresh, busy: busy || showing, trouble, setTrouble, startOver }
}

/** Drops what an earlier form left behind once it turns out to be recorded. Only asks, and sends nothing again. */
export async function forgetRecorded(storageKey: string): Promise<void> {
  const kept = readKept(storageKey)
  if (!kept) return
  const reply = await write('wasRecorded', kept.id)
  if ('recorded' in reply && reply.recorded) forget(storageKey, kept)
}

export function useForgetRecorded(storageKey: string) {
  useEffect(() => { void forgetRecorded(storageKey) }, [storageKey])
}
