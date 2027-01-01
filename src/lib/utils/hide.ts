/**
 * Replaces what one person does not want to see: of whom they blocked, and what
 * they reported. Only texts and photos. No row is left out or moved and no amount,
 * id or date is touched, so the ledger adds up as it does for everybody else.
 * What was replaced has `hidden: true`; everything else stays as it is.
 * Used by the server only, for the website and the app (src/lib/hidden.ts).
 */

/** As my_hidden returns it (0040). `reported`: how many things were reported and still hide, also those that are in no list any more */
export type HiddenRow = { blocked: { id: string; since: string }[]; members: string[]; expenses: string[]; trips: string[]; entries: string[]; reported: number }
/** For the settings */
export type HiddenByMe = { people: HiddenRow['blocked']; reported: number }

/** `blocked`: everything they wrote goes. `reported`: a person only loses the name and the photo. */
export type Hidden = { blocked: Set<string>; reported: Record<'members' | 'expenses' | 'trips' | 'entries', Set<string>> }

/**
 * As known_texts returns it (0040): titles that are certainly of somebody else, the offline members
 * whose name is hidden (by every id an entry has for them), and names that give a hidden person away
 */
export type KnownTexts = { titles: string[]; offline: string[]; names: string[] }
export const NOTHING_KNOWN: KnownTexts = { titles: [], offline: [], names: [] }

/** Throws for anything else than all three lists: a missing one would show what is hidden. */
export function toKnown(answer: unknown): KnownTexts {
  const { titles, offline, names } = (answer ?? {}) as Partial<KnownTexts>
  if (!isIds(titles) || !isIds(offline) || !isIds(names)) throw new Error('Got no list of what may be shown')
  return { titles, offline, names }
}

export const HIDDEN_TITLE = '已收起的費用'
export const HIDDEN_NAME = '已收起的名字'
const DELETED_NAME = '已刪除使用者'

const isIds = (value: unknown): value is string[] => Array.isArray(value) && value.every(id => typeof id === 'string')

/** Throws for anything else than a whole list: read as empty, it would show what is hidden. */
export function toHidden(row: unknown): Hidden {
  const { blocked, members, expenses, trips, entries } = (row ?? {}) as Partial<HiddenRow>
  const ids = Array.isArray(blocked) ? blocked.map(b => b?.id) : null
  if (!isIds(ids) || !isIds(members) || !isIds(expenses) || !isIds(trips) || !isIds(entries)) throw new Error('Got no list of what is hidden')
  return { blocked: new Set(ids), reported: { members: new Set(members), expenses: new Set(expenses), trips: new Set(trips), entries: new Set(entries) } }
}

export const hidesAnything = ({ blocked, reported }: Hidden): boolean => blocked.size > 0 || Object.values(reported).some(ids => ids.size > 0)

/**
 * The same for two lists that hide the same, and another one as soon as they differ, without saying
 * what is in them. The app keeps it with what it stores, to find out that something was hidden since.
 * Always of the very list that the texts were replaced with: read again, it may be a newer one.
 */
export async function hiddenMark({ blocked, reported: { members, expenses, trips, entries } }: Hidden): Promise<string> {
  const lists = [blocked, members, expenses, trips, entries].map(ids => [...ids].sort())
  return Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(lists)))).toString('base64url')
}

export const hidesPerson = (hidden: Hidden, id: string): boolean => hidden.blocked.has(id) || hidden.reported.members.has(id)

/** The name as this person may see it */
export function nameSeen(hidden: Hidden, id: string, name: string): string {
  if (!hidesPerson(hidden, id) || name === DELETED_NAME) return name
  return `${hidden.blocked.has(id) ? '已封鎖' : '已檢舉'}的成員 ${id.slice(0, 4)}`
}

/** What a form for the name starts with: never what stands in for it, or saving would make that the name. */
export const nameToEdit = (person: { display_name: string; hidden?: boolean }): string => (person.hidden ? '' : person.display_name)

/** Somebody typed, or a form sent back, what only stands in for a hidden name */
export const isStandIn = (name: string): boolean => name.trim() === HIDDEN_NAME || /^已(封鎖|檢舉)的成員 [0-9a-f]{4}$/.test(name.trim())

/** `{display_name, …}` of the person `id` */
function personSeen<P>(hidden: Hidden, id: string, person: P): P {
  const { display_name: name } = (person ?? {}) as { display_name?: string }
  if (name === undefined || !hidesPerson(hidden, id)) return person
  return { ...person, display_name: nameSeen(hidden, id, name), ...('avatar_url' in (person as object) && { avatar_url: null }), hidden: true, ...(hidden.blocked.has(id) && { blocked: true }) }
}

type TripText = { id: string; name: string; created_by: string }
export function tripSeen<T extends TripText>(hidden: Hidden, trip: T): T {
  if (!hidesAnything(hidden)) return trip
  if (!trip.id || !trip.created_by) throw new Error('Cannot tell whose ledger it is')
  const byBlocked = hidden.blocked.has(trip.created_by)
  if (!byBlocked && !hidden.reported.trips.has(trip.id)) return trip
  return { ...trip, name: `${byBlocked ? '已封鎖的成員' : '已檢舉'}的帳本 ${trip.id.slice(0, 4)}`, hidden: true }
}

type Row = Record<string, unknown>

function expenseSeen(hidden: Hidden, expense: Row): Row {
  const { id, created_by: author, paid_by: payerId, payer, kind } = expense as { id?: string; created_by?: string; paid_by?: string; payer?: unknown; kind?: string }
  // Only numbers and ids in it
  if (!('title' in expense || 'note' in expense || payer)) return expense
  if (!id || !author || (payer && !payerId)) throw new Error('Cannot tell whose expense it is')
  const seen = payer ? { ...expense, payer: personSeen(hidden, payerId!, payer) } : expense
  if (!hidden.blocked.has(author) && !hidden.reported.expenses.has(id)) return seen
  return {
    ...seen,
    // That of a repayment is ours, 「還款」
    ...('title' in seen && kind !== 'settlement' && { title: HIDDEN_TITLE }),
    ...(seen.note ? { note: null } : {}),
    hidden: true,
  }
}

/** What readLedger returns. The columns that say whose something is have to be in it, or this throws. */
export function ledgerSeen<L extends { trip: unknown; members: unknown[]; expenses: unknown[] }>(hidden: Hidden, ledger: L): L {
  if (!hidesAnything(hidden)) return ledger
  const trip = ledger.trip as Row
  return {
    ...ledger,
    trip: 'name' in trip ? tripSeen(hidden, trip as TripText) : trip,
    members: (ledger.members as Row[]).map(member => {
      if (!member.profiles) return member
      const id = (member.user_id ?? (member.profiles as Row).id) as string | undefined
      if (!id) throw new Error('Cannot tell who a member is')
      return { ...member, profiles: personSeen(hidden, id, member.profiles) }
    }),
    expenses: (ledger.expenses as Row[]).map(expense => expenseSeen(hidden, expense)),
  }
}

type Entry = { id: string; actor_id: string; action?: string; actor?: unknown; details: unknown }
type Details = { title?: string; offline_id?: string; name?: string; old_name?: string; offline_name?: string; user_id?: string; old?: Row; new?: Row; changed?: { title: string }[] }

/** Every title in these entries, to ask known_texts about */
export const titlesIn = (rows: { details: unknown }[]): string[] => [...new Set(rows.flatMap(row => {
  const { title, old, new: now, changed } = (row.details ?? {}) as Details
  return [title, old?.title, now?.title, ...(changed ?? []).map(c => c.title)].filter((t): t is string => typeof t === 'string')
}))]

/** For everybody: the entry says that a note was changed or removed, never what it said. */
function withoutNotes(details: Details): Details {
  const bare = (diff: Row | undefined) => (diff && 'note' in diff ? { ...diff, note: diff.note ? '…' : null } : diff)
  return details.old || details.new ? { ...details, old: bare(details.old), new: bare(details.new) } : details
}

/**
 * The entries of the activity. They do not say who wrote a title (0029), so in
 * those of others one is shown only when `known` says that it is somebody else's.
 */
export function activitySeen<E extends Entry>(hidden: Hidden, rows: E[], known: KnownTexts): E[] {
  const any = hidesAnything(hidden)
  return rows.map(row => {
    const details = withoutNotes((row.details ?? {}) as Details)
    if (!any) return { ...row, details }
    const all = hidden.blocked.has(row.actor_id) || hidden.reported.entries.has(row.id)
    // That of a repayment is ours
    const title = (text: string) => ((!all && known.titles.includes(text)) || (row.action === 'settlement.deleted' && text === '還款') ? text : HIDDEN_TITLE)
    const aboutHidden = (!!details.user_id && hidesPerson(hidden, details.user_id)) || (!!details.offline_id && known.offline.includes(details.offline_id))
    const name = (text: string) => (all || aboutHidden || known.names.includes(text) ? HIDDEN_NAME : text)
    const diff = (part: Row | undefined) => (typeof part?.title === 'string' ? { ...part, title: title(part.title) } : part)
    const seen: Details = {
      ...details,
      ...(typeof details.title === 'string' && { title: title(details.title) }),
      ...(details.old && { old: diff(details.old) }),
      ...(details.new && { new: diff(details.new) }),
      ...(Array.isArray(details.changed) && { changed: details.changed.map(c => ({ ...c, title: title(c.title) })) }),
      ...(typeof details.name === 'string' && { name: name(details.name) }),
      ...(typeof details.old_name === 'string' && { old_name: name(details.old_name) }),
      ...(typeof details.offline_name === 'string' && { offline_name: name(details.offline_name) }),
    }
    const changed = JSON.stringify(seen) !== JSON.stringify(details)
    // What the ledger was called then. The entry does not say it, so there is no original to offer.
    if (row.action === 'trip.info_updated' && typeof details.name === 'string') seen.name = HIDDEN_NAME
    return { ...row, actor: personSeen(hidden, row.actor_id, row.actor), details: seen, ...(changed && { hidden: true }) }
  })
}
