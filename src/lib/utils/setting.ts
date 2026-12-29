import { UNSURE } from '@/lib/utils/rpc-outcome'

/** Of each setting (0036): another number with every write, only ever compared */
export type Versions = Record<string, number>

/** What tells the database which request is older. */
export type Stamp = {
  /** One for each content that is sent, the same when that is sent again */
  requestId: string
  /** When the form was opened */
  versions: Versions
  /** What this form sent before, with other content */
  earlier: string[]
}

/** `versions`: what to start from next. Blocked without them: sending the same again makes no sense. */
export type SettingReply =
  | { success: true; versions: Versions }
  | { error: string; changed: true; versions?: Versions }
  | { error: string; unsure?: true }

/** A page from before this was asked for: without it nobody can tell old from new. */
export const OLD_PAGE = '網站剛剛更新，這次沒有存。請重新整理後再試一次。'
export const OTHER_ACCOUNT = '登入的帳號換了，這次沒有存。請重新整理。'

export function isStamp(stamp: unknown): stamp is Stamp {
  const { requestId, versions } = (stamp ?? {}) as Partial<Stamp>
  return typeof requestId === 'string' && requestId !== '' && isVersions(versions)
}

const isVersions = (versions: unknown): versions is Versions =>
  typeof versions === 'object' && versions !== null && !Array.isArray(versions)
  && Object.values(versions).length > 0 && Object.values(versions).every(Number.isInteger)

export const stampParams = ({ requestId, versions, earlier }: Stamp) =>
  ({ p_request_id: requestId, p_versions: versions, p_earlier: earlier ?? [] })

type Conflict<Current> = { current: Current; fields: string[]; versions: Versions }

/**
 * The answer of a save_* function in words; anything but its three known
 * answers proves nothing. `what` was changed, and what that means now.
 */
export function settingReply<Current>(data: unknown, what: string | ((now: Conflict<Current>) => string), explain: (now: Conflict<Current>) => string | { final: string }): SettingReply {
  const { status, versions, fields, current, was_saved } = (data ?? {}) as Record<string, unknown>
  if (!isVersions(versions)) return { error: UNSURE, unsure: true }
  if (status === 'saved' || status === 'already_done') return { success: true, versions }
  if (status !== 'conflict' || current === undefined || !Array.isArray(fields)) return { error: UNSURE, unsure: true }

  const now = { current: current as Current, fields: fields as string[], versions }
  const name = typeof what === 'string' ? what : what(now)
  const start = was_saved ? `你先前送出的已經存好，之後${name}又被改過` : `${name}剛剛被改過（也可能是你先前送出的那次）`
  const rest = explain(now)
  return typeof rest === 'string'
    ? { changed: true, versions, error: `${start}，${rest}` }
    : { changed: true, error: `${start}，${rest.final}` }
}

/** How to go on after a blocked request: `keep` is what to do to leave it as it is now. */
export const howToGoOn = (button: string, keep: string) =>
  `你填的還沒有存進去：要改用你填的，請再按一次「${button}」；要留著現在的，${keep}。`
