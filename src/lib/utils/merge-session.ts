import { isFinalError, isStaleAfter, LEDGER_CHANGED, type MergeChoice, type MergeChoices, type MergeError, type MergeReviewData } from '@/lib/utils/member-merge'

export type PreviewReply = { preview: MergeReviewData } | MergeError
export type MergeReply = { offlineName: string } | MergeError

export type MergeState = {
  /** The amounts on screen; null = none that may be trusted */
  preview: MergeReviewData | null
  /** What the user picked by hand. The rest follows the default, even if that changes. */
  picked: MergeChoices
  loading: boolean
  merging: boolean
  /** Someone changed the ledger meanwhile: the user has to look again */
  outdated: string | null
  error: string | null
  /** Nothing to retry: these two can no longer be merged */
  final: boolean
  /** The merge may have happened all the same */
  unsure: boolean
}

type Calls = {
  fetchPreview: (picked: MergeChoices) => Promise<PreviewReply>
  merge: (preview: MergeReviewData) => Promise<MergeReply>
  /** For a call that threw: no connection, or a reply that never came */
  thrown: (sent: boolean) => MergeError
  /** The members and amounts behind the dialog may be old */
  onStale: () => void
}

export type MergeSession = ReturnType<typeof createMergeSession>

/**
 * One merge from preview to result, without any rendering. Only the newest
 * preview request may change the screen, and only a preview that matches the
 * choices on screen can be confirmed. A session merges once and never retries by
 * itself: after an undo the old version is valid again, so sending an old
 * request again would merge again.
 */
export function createMergeSession({ fetchPreview, merge, thrown, onStale }: Calls) {
  let state: MergeState = { preview: null, picked: {}, loading: false, merging: false, outdated: null, error: null, final: false, unsure: false }
  /** Choices the preview on screen was made with */
  let settled: MergeChoices = {}
  let latest = 0
  let finished = false
  const listeners = new Set<() => void>()

  function set(patch: Partial<MergeState>) {
    state = { ...state, ...patch }
    listeners.forEach(listener => listener())
  }

  const request = (picked: MergeChoices) => fetchPreview(picked).catch(() => thrown(false))

  async function load(): Promise<void> {
    if (finished) return
    const mine = ++latest
    set({ loading: true, error: null, unsure: false })
    let picked = state.picked
    let reply = await request(picked)

    // A picked expense was deleted or no longer has both people. Ask what is
    // there now, then keep the choices that still exist.
    const dropped = 'code' in reply && reply.code === 'INVALID_CHOICES'
    if (dropped && mine === latest) {
      reply = await request({})
      if ('preview' in reply) {
        const { choices } = reply.preview
        picked = Object.fromEntries(Object.entries(picked).filter(([id]) => Object.hasOwn(choices, id)))
        if (Object.entries(picked).some(([id, choice]) => choices[id] !== choice)) reply = await request(picked)
      }
    }
    if (mine !== latest) return

    if ('preview' in reply) {
      settled = picked
      set({ preview: reply.preview, picked, loading: false, ...(dropped && { outdated: LEDGER_CHANGED }) })
      return
    }
    const final = isFinalError(reply.code)
    // The amounts on screen are still right for the choices they were made
    // with, so go back to those, unless the ledger is known to have changed.
    const keep = state.preview && !final && !dropped && reply.code !== 'TRY_AGAIN'
    set({ loading: false, error: reply.error, final, ...(keep ? { picked: settled } : { preview: null }) })
    if (final) onStale()
  }

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    load,

    choose(expenseId: string, choice: MergeChoice): Promise<void> {
      if (finished || state.merging || state.final) return Promise.resolve()
      set({ picked: { ...state.picked, [expenseId]: choice } })
      return load()
    },

    /** Merges what is on screen. Resolves to the merged name, or null when it did not happen. */
    async confirm(): Promise<string | null> {
      const { preview, loading, merging, final } = state
      if (finished || !preview || loading || merging || final || preview.amounts.rateMissing) return null
      set({ merging: true, error: null, unsure: false, outdated: null })
      const reply = await merge(preview).catch(() => thrown(true))
      if ('offlineName' in reply) {
        finished = true
        set({ merging: false })
        return reply.offlineName
      }
      if (reply.code === 'PREVIEW_OUTDATED' || reply.code === 'INVALID_CHOICES') {
        set({ merging: false, preview: null, outdated: LEDGER_CHANGED })
        await load()
        return null
      }
      if (reply.code === 'RATE_MISSING') {
        // The new preview has no rate either, and says so itself
        set({ merging: false, preview: null })
        await load()
        return null
      }
      const over = isFinalError(reply.code)
      set({ merging: false, error: reply.error, unsure: reply.code === 'UNKNOWN', final: over, ...(over && { preview: null }) })
      if (isStaleAfter(reply.code)) onStale()
      return null
    },
  }
}
