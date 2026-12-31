import { describe, expect, it, vi } from 'vitest'
import { mergeError, type MergeChoices, type MergeReviewData } from '@/lib/utils/member-merge'
import { createMergeSession, type MergeReply, type PreviewReply } from '@/lib/utils/merge-session'

const DEFAULTS: MergeChoices = { a: 'resplit', b: 'add' }
const previewOf = (choices: MergeChoices, version = JSON.stringify(choices)): MergeReviewData =>
  ({ version, choices, expenses: [], settlements: [], expense_count: 0, exchangeRate: null, amounts: { people: [], absorbed: { asked: 0, left: 0, sent: 0, received: 0 }, rateMissing: false } })
const fail = (code: string, sent = false) => mergeError({ message: code }, sent)

/** Answers like the database: unknown choices are refused, the rest gets the default. */
function setup(defaults: MergeChoices = DEFAULTS) {
  const db = { defaults }
  const fetchPreview = vi.fn(async (picked: MergeChoices): Promise<PreviewReply> =>
    Object.keys(picked).some(id => !(id in db.defaults)) ? fail('INVALID_CHOICES') : { preview: previewOf({ ...db.defaults, ...picked }) })
  const merge = vi.fn(async (preview: MergeReviewData): Promise<MergeReply> => (void preview, { offlineName: '爸爸' }))
  const onStale = vi.fn()
  const session = createMergeSession({ fetchPreview, merge, thrown: sent => mergeError(null, sent), onStale })
  return { db, fetchPreview, merge, session, onStale }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

describe('merge session: preview', () => {
  it('asks the database again after a choice, and shows only its answer', async () => {
    const { session, fetchPreview } = setup()
    await session.load()
    const before = session.getState().preview
    const change = session.choose('a', 'add')
    expect(session.getState()).toMatchObject({ loading: true, picked: { a: 'add' }, preview: before })
    await change
    expect(fetchPreview).toHaveBeenLastCalledWith({ a: 'add' })
    expect(session.getState()).toMatchObject({ loading: false, preview: { choices: { a: 'add', b: 'add' } } })
  })

  it('ignores an older preview that arrives late', async () => {
    const { session, fetchPreview } = setup()
    await session.load()
    const first = deferred<PreviewReply>()
    const second = deferred<PreviewReply>()
    fetchPreview.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const one = session.choose('a', 'add')
    const two = session.choose('a', 'resplit')
    second.resolve({ preview: previewOf(DEFAULTS, 'new') })
    await two
    first.resolve({ preview: previewOf({ a: 'add', b: 'add' }, 'old') })
    await one
    expect(session.getState()).toMatchObject({ loading: false, picked: { a: 'resplit' }, preview: { version: 'new' } })
  })

  it('goes back to the previous choice when the amounts cannot be fetched', async () => {
    const { session, fetchPreview } = setup()
    await session.load()
    fetchPreview.mockRejectedValueOnce(new Error('offline'))
    await session.choose('a', 'add')
    const state = session.getState()
    expect(state.picked).toEqual({})
    expect(state.preview?.choices).toEqual(DEFAULTS)
    expect(state.error).toContain('請再試一次')
  })

  it('drops the amounts on screen while the ledger keeps changing, and lets the user ask again', async () => {
    const { session, fetchPreview } = setup()
    await session.load()
    fetchPreview.mockResolvedValueOnce(fail('TRY_AGAIN'))
    await session.choose('a', 'add')
    expect(session.getState()).toMatchObject({ preview: null, picked: { a: 'add' }, final: false, error: expect.stringContaining('再按一次') })
    expect(await session.confirm()).toBeNull()
    await session.load()
    expect(session.getState().preview?.choices).toEqual({ a: 'add', b: 'add' })
  })
  it('shows no amounts and offers no retry when the two cannot be merged', async () => {
    const { session, fetchPreview, merge } = setup()
    fetchPreview.mockResolvedValueOnce(fail('ALREADY_BOUND_ANOTHER'))
    await session.load()
    expect(session.getState()).toMatchObject({ preview: null, final: true })
    expect(await session.confirm()).toBeNull()
    expect(merge).not.toHaveBeenCalled()
  })
})

describe('merge session: confirm', () => {
  it('sends the preview on screen, once', async () => {
    const { session, merge } = setup()
    await session.load()
    const [first, second] = await Promise.all([session.confirm(), session.confirm()])
    expect([first, second]).toEqual(['爸爸', null])
    expect(merge).toHaveBeenCalledTimes(1)
    expect(merge.mock.calls[0][0]).toBe(session.getState().preview)
  })

  it('sends nothing more after it merged, so an undone merge cannot come back', async () => {
    const { session, merge, fetchPreview } = setup()
    await session.load()
    expect(await session.confirm()).toBe('爸爸')
    fetchPreview.mockClear()
    expect(await session.confirm()).toBeNull()
    await session.choose('a', 'add')
    await session.load()
    expect(await session.confirm()).toBeNull()
    expect(merge).toHaveBeenCalledTimes(1)
    expect(fetchPreview).not.toHaveBeenCalled()
  })

  it('never retries a failed merge by itself', async () => {
    const { session, merge } = setup()
    await session.load()
    for (const code of ['TRY_AGAIN', 'UNKNOWN', 'PREVIEW_OUTDATED']) {
      merge.mockClear()
      merge.mockResolvedValueOnce(fail(code, true))
      await session.confirm()
      expect(merge).toHaveBeenCalledTimes(1)
    }
  })

  it('cannot confirm while new amounts are on the way', async () => {
    const { session, merge } = setup()
    await session.load()
    const change = session.choose('a', 'add')
    expect(await session.confirm()).toBeNull()
    await change
    expect(merge).not.toHaveBeenCalled()
  })

  it('PREVIEW_OUTDATED: loads new amounts, keeps choices that still exist, waits for another press', async () => {
    const { db, session, merge } = setup()
    await session.load()
    await session.choose('a', 'add')
    await session.choose('b', 'resplit')
    // Someone deleted b and added c.
    db.defaults = { a: 'resplit', c: 'resplit' }
    merge.mockResolvedValueOnce(fail('PREVIEW_OUTDATED', true))
    expect(await session.confirm()).toBeNull()
    expect(session.getState()).toMatchObject({
      picked: { a: 'add' }, loading: false, merging: false, error: null,
      outdated: expect.stringContaining('帳目或匯率剛剛有人改過'), preview: { choices: { a: 'add', c: 'resplit' } },
    })
    expect(merge).toHaveBeenCalledTimes(1)
    expect(await session.confirm()).toBe('爸爸')
    expect(session.getState().outdated).toBeNull()
  })

  it('does not keep outdated amounts when the new ones cannot be fetched', async () => {
    const { session, merge, fetchPreview } = setup()
    await session.load()
    await session.choose('a', 'add')
    merge.mockResolvedValueOnce(fail('PREVIEW_OUTDATED', true))
    fetchPreview.mockRejectedValueOnce(new Error('offline'))
    await session.confirm()
    expect(session.getState()).toMatchObject({ preview: null, final: false, picked: { a: 'add' } })
    await session.load()
    expect(session.getState().preview?.choices.a).toBe('add')
  })

  it('never reports success on an error, and lets the user press again', async () => {
    const { session, merge } = setup()
    await session.load()
    merge.mockResolvedValueOnce(fail('TRY_AGAIN', true))
    expect(await session.confirm()).toBeNull()
    expect(session.getState().error).toContain('請再按一次')
    merge.mockRejectedValueOnce(new Error('offline'))
    expect(await session.confirm()).toBeNull()
    expect(session.getState()).toMatchObject({ merging: false, error: expect.stringContaining('不確定有沒有完成') })
    expect(await session.confirm()).toBe('爸爸')
  })
})

describe('merge session: the member list behind is old', () => {
  it('when the first preview is refused for good', async () => {
    const { session, fetchPreview, onStale } = setup()
    fetchPreview.mockResolvedValueOnce(fail('MEMBER_UNAVAILABLE'))
    await session.load()
    expect(onStale).toHaveBeenCalledTimes(1)
  })
  it('when a changed choice is refused for good', async () => {
    const { session, fetchPreview, onStale } = setup()
    await session.load()
    fetchPreview.mockResolvedValueOnce(fail('TARGET_UNAVAILABLE'))
    await session.choose('a', 'add')
    expect(onStale).toHaveBeenCalledTimes(1)
  })
  it('when the merge is refused for good, at once or on the new preview', async () => {
    const { session, merge, onStale } = setup()
    await session.load()
    merge.mockResolvedValueOnce(fail('ALREADY_BOUND_ANOTHER', true))
    await session.confirm()
    expect(onStale).toHaveBeenCalledTimes(1)

    const other = setup()
    await other.session.load()
    other.merge.mockResolvedValueOnce(fail('PREVIEW_OUTDATED', true))
    other.fetchPreview.mockResolvedValueOnce(fail('MEMBER_UNAVAILABLE'))
    await other.session.confirm()
    expect(other.onStale).toHaveBeenCalledTimes(1)
  })
  it('when nobody knows whether the merge happened', async () => {
    const { session, merge, onStale } = setup()
    await session.load()
    merge.mockRejectedValueOnce(new Error('offline'))
    await session.confirm()
    expect(onStale).toHaveBeenCalledTimes(1)
  })
  it('but not when nothing changed', async () => {
    const { session, merge, fetchPreview, onStale } = setup()
    fetchPreview.mockRejectedValueOnce(new Error('offline'))
    await session.load()
    await session.load()
    merge.mockResolvedValueOnce(fail('TRY_AGAIN', true))
    await session.confirm()
    expect(onStale).not.toHaveBeenCalled()
  })
})
