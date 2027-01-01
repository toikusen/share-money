import type { Writes } from '@/app/api/write/route'
import { dataOf, readPage, type Page } from './routes'
import { within, type Session } from './session'

/** What the server said the last time, and when it was asked. `locked`: the phone is, so nobody knows whether there is anything. */
export type Found = { page: Page; at: number } | 'locked' | null
/** Taken when something is asked for, and handed in with the answer */
export type Ticket = { order: number; round: number; user: string | null; at: number }
type Kept = { v: number; user: string; epoch: string; mark: string; at: number; result: Record<string, unknown> }
type Deps = {
  /** ShellPlugin.swift. All of them fail instead of guessing. */
  files: { names(): Promise<string[]>; read(name: string): Promise<string | undefined>; write(name: string, value: string): Promise<void>; erase(name?: string): Promise<void> }
  /** In the Keychain: a file counts only with the epoch that is in there */
  epochs: { read(): Promise<string | undefined>; write(value: string): Promise<void> }
  /** Something has to go and may not be gone yet. At once, and also there after the app was ended. */
  doubt: { get(): boolean; set(on: boolean): void }
  session: Pick<Session, 'getState' | 'subscribe' | 'id'>
  /** Somebody asked to delete this account, and nobody knows whether it is still there */
  deleting: () => boolean
  /** What is in the storage for forms that were sent: `sent:` with kind, person and ledger, and what is in it */
  forms: () => [string, string][]
  now?: () => number
}

const VERSION = 1
const LIST = 'trips'
const MOST_LEDGERS = 10
const KEPT_FOR_MS = 7 * 24 * 60 * 60_000
/** Nothing that somebody sends waits longer than this for a file to go */
const LIMIT_MS = 3_000

/** The only writes that leave everything as it is. Whatever is added later clears all of it. */
const HARMLESS: ReadonlySet<string> = new Set<keyof Writes>(['saveDevice', 'forgetDevice', 'saveAppleGrant', 'wasRecorded', 'previewMemberMerge', 'originalText'])
/** The writes that change one ledger only, and where they say which. Confirming changes the number on the list too. */
const ONE_LEDGER = new Map<string, (args: unknown[]) => unknown>([
  ...(['createExpense', 'updateExpense', 'createSettlement'] satisfies (keyof Writes)[]).map(name => [name, ([sent]: unknown[]) => (sent as { tripId?: unknown } | null)?.tripId] as const),
  ['deleteExpense' satisfies keyof Writes, ([, trip]) => trip],
])

/** The same however often one filled-in form is sent (lib/submission.ts). What has no number is told by what was sent. */
function numberOf(name: string, args: unknown[]): string {
  if (name === 'wasRecorded') return String(args[0])
  const numbers = args.map(arg => arg as { requestId?: unknown; request_id?: unknown } | null).map(arg => arg?.requestId ?? arg?.request_id)
  return String(numbers.find(Boolean) ?? `${name} ${JSON.stringify(args)}`)
}
/** An answer after which nobody knows whether it was recorded, as in lib/write.ts */
const isUnsure = (reply: object | null) => reply === null || ('unsure' in reply && reply.unsure === true)
/** Whether the server now has what was sent with this number, perhaps since an earlier time. Refusing it again says nothing about that time. */
const isRecorded = (name: string, reply: object | null) =>
  reply !== null && (name === 'wasRecorded' ? 'recorded' in reply && reply.recorded === true : !isUnsure(reply) && (!('error' in reply) || 'changed' in reply))

/**
 * The forms of somebody that were sent and not answered, as lib/submission.ts keeps them, by number
 * and with the ledger. What cannot be read never goes away, and may be about any ledger.
 */
function formsWithoutAnswer(forms: Deps['forms'], user: string): Map<string, string | null> {
  const found = new Map<string, string | null>()
  let all: [string, string][]
  try { all = forms() } catch { return found.set('unreadable', null) }
  for (const [key, raw] of all) {
    const [, kind, of, trip] = key.split(':'), ledger = idIn(trip)
    if (!['expense', 'settlement'].includes(kind) || (of !== user && ledger !== null)) continue
    let id: unknown
    try { id = JSON.parse(raw)?.id } catch { /* below */ }
    found.set(typeof id === 'string' && id ? id : key, ledger)
  }
  return found
}

const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const idIn = (value: unknown): string | null => (typeof value === 'string' && ID.test(value.toLowerCase()) ? value.toLowerCase() : null)
/** Whether this page can be there without a connection */
export const isKept = (path: string): boolean => fileOf(dataOf(path)) !== null
/** The file for what comes from `source` (routes.ts); null = never kept */
const fileOf = (source: string): string | null => (source === '/trips' ? LIST : idIn(/^\/trips\/([^/]+)$/.exec(source)?.[1]))
const idsIn = (list: Record<string, unknown>) => new Set((list.trips as { id: string }[]).map(trip => trip.id))
const worked = (work: Promise<unknown>): Promise<boolean> => work.then(() => true, () => false)

/**
 * The last answers of the server, for reading them without a connection. What must
 * not be seen any more is made worthless first (another epoch) and erased then, so
 * that it stays unseen when erasing fails. Whatever cannot be told counts as nothing.
 */
export function createKeeping({ files, epochs, doubt, forms, session, deleting, now = Date.now }: Deps) {
  const listeners = new Set<() => void>()
  /** Goes up whenever something may have become worthless: what was asked for before is not kept any more. Stands for the epoch too, which may still be being read. */
  let round = 0
  let orders = 0
  /** How many writes that change something have no answer yet */
  let sending = 0
  /** Sent without a certain answer, by number, and the ledger it may still change; null = it may be any. What the server says about that one may be from before. */
  const unsure = new Map<string, string | null>()
  /** The same from before the app was opened, of `formsOf` */
  let unsureBefore = new Map<string, string | null>(), formsOf: string | null = null
  /** Under way: what has to go */
  let removing = 0
  /** What is there is known. Then these three say it. */
  let surveyed = false
  let epoch: string | null = null
  let mark: string | null = null
  const kept = new Map<string, { at: number; order: number }>()
  /** How many questions had been asked when `mark` came: the server may have seen any of them before whatever changed it. */
  let marked = 0
  /** One change of the files after the other */
  let turn: Promise<unknown> = Promise.resolve()

  function inTurn<T>(work: () => Promise<T>): Promise<T> {
    const done = turn.then(work)
    turn = done.catch(() => {})
    return done
  }

  const me = () => { const { phase, user } = session.getState(); return phase === 'signedIn' && session.id() !== null ? user : null }
  const expired = (at: number) => at > now() || now() - at > KEPT_FOR_MS
  const mayStillChange = (name: string) => [...unsure.values(), ...unsureBefore.values()].some(ledger => ledger === null || ledger === name)
  const maybeKept = (name: string, ticket: Ticket) => !mayStillChange(name) && ticket.round === round && sending === 0 && ticket.user !== null && ticket.user === me() && !deleting()

  /** Once for everybody who signs in. Not later: what is sent from here on tells by itself how it ended. */
  function readForms() {
    const user = me()
    if (!user || user === formsOf) return
    formsOf = user
    unsureBefore = formsWithoutAnswer(forms, user)
  }
  readForms()

  /** What a file says, as far as it alone can tell; null = it does not count */
  function counted(raw: string | undefined): Kept | null {
    try {
      const file = JSON.parse(raw ?? 'null') as Kept | null
      if (!file || file.v !== VERSION || epoch === null || file.epoch !== epoch || file.user !== me() || file.result?.me !== file.user) return null
      return typeof file.at === 'number' && !expired(file.at) && typeof file.mark === 'string' && file.mark ? file : null
    } catch { return null }
  }

  function nothingKnown() { surveyed = false; epoch = mark = null; kept.clear() }
  /** Either of the two is enough. Only in turn. */
  async function wipe(): Promise<boolean> {
    nothingKnown()
    const changed = await worked(epochs.write(crypto.randomUUID()))
    return await worked(files.erase()) || changed
  }

  /** One file, or everything. From the first line on nothing of it is shown or kept any more. */
  function remove(name?: string): Promise<void> {
    round++
    removing++
    doubt.set(true)
    if (name) kept.delete(name)
    else nothingKnown()
    listeners.forEach(listener => listener())
    return inTurn(async () => {
      const gone = (name !== undefined && await worked(files.erase(name))) || await wipe()
      if (--removing === 0 && gone) doubt.set(false)
    })
  }

  /** Finds out what is there, and removes what does not count. Again with every call until it worked. */
  const survey = (): Promise<'known' | 'locked' | 'unknown'> => inTurn(async () => {
    if (surveyed) return 'known'
    const mine = round, user = me()
    if (!user) return 'unknown'
    if (doubt.get()) {
      if (!await wipe()) return 'unknown'
      if (removing === 0) doubt.set(false)
    }
    try {
      const names = await files.names()
      let current = await epochs.read()
      if (!current) { current = crypto.randomUUID(); await epochs.write(current) }
      epoch = current
      const marks = new Set<string>()
      for (const name of names) {
        const file = counted(await files.read(name))
        if (file && !mayStillChange(name)) { marks.add(file.mark); kept.set(name, { at: file.at, order: 0 }) }
        else await files.erase(name).catch(() => {})
      }
      if (mine !== round || user !== me()) { nothingKnown(); return 'unknown' }
      // Two of them: something was hidden in between, and nobody knows which is the newer one
      if (marks.size > 1) { if (!await wipe()) doubt.set(true); return 'unknown' }
      mark = [...marks][0] ?? null
      surveyed = true
      return 'known'
    } catch { nothingKnown(); return 'locked' }
  })

  async function store(name: string, result: Record<string, unknown>, ticket: Ticket, its: string) {
    if (!maybeKept(name, ticket) || !surveyed || (kept.get(name)?.order ?? -1) > ticket.order) return
    const file: Kept = { v: VERSION, user: ticket.user!, epoch: epoch!, mark: its, at: ticket.at, result }
    const written = await worked(files.write(name, JSON.stringify(file)))
    if (!surveyed) return
    if (written) kept.set(name, { at: ticket.at, order: ticket.order })
    const drop = async (names: string[]) => { let all = true; for (const gone of names) { if (await worked(files.erase(gone))) kept.delete(gone); else all = false } return all }
    if (name === LIST) {
      const ids = idsIn(result)
      const all = await drop([...kept].filter(([other, { order }]) => other !== LIST && !ids.has(other) && order < ticket.order).map(([other]) => other))
      // The list from before still has what is not mine any more.
      if (!written && !all) void remove()
    } else {
      await drop([...kept].filter(([other]) => other !== LIST).sort(([, a], [, b]) => b.at - a.at || b.order - a.order).slice(MOST_LEDGERS).map(([other]) => other))
    }
  }

  let before = session.getState()
  session.subscribe(() => {
    const last = before, { phase, user } = before = session.getState()
    readForms()
    if (phase === 'signedOut' || phase === 'expired' || (last.user && last.user !== user)) void remove()
  })

  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    /** Another number as soon as something had to go: what was found before does not count any more. */
    changes: () => round,

    /** Right before the server is asked. While a write is on its way nobody knows whether the answer has it: its end makes this one worthless. */
    asks: (): Ticket => ({ order: ++orders, round, user: me(), at: now() }),

    /** What the server answered to whoever is signed in. `result` is whole and theirs. */
    async answered(source: string, result: Record<string, unknown>, ticket: Ticket): Promise<void> {
      const name = fileOf(source), asked = orders
      if (!name || !ticket.user) return
      await survey()
      if (ticket.user !== me()) return
      const its = typeof result.hiddenMark === 'string' && result.hiddenMark ? result.hiddenMark : null
      let valid = maybeKept(name, ticket)
      if (!its || !surveyed || (mark !== null && its !== mark)) {
        // Something was hidden or shown again elsewhere, or that cannot be told: everything from before goes, whatever else this answer is good for.
        const late = ticket.order <= marked
        const gone = remove()
        // Both were on their way at the same time, and the server may have seen them in the other order.
        if (!its || late) return gone
        ticket = { ...ticket, round }
        await survey()
        valid &&= maybeKept(name, ticket)
      }
      if (!valid || !surveyed) return
      // Somebody else's answer may have been first, after the files were cleared
      if (mark !== null && its !== mark) return remove()
      mark = its
      marked = Math.max(marked, asked)
      await inTurn(() => store(name, result, ticket, its))
    },

    /** The server says that there is no such ledger, or that it is not mine any more. */
    async gone(source: string, ticket: Ticket): Promise<void> {
      const name = fileOf(source)
      if (!name || name === LIST || !ticket.user || ticket.user !== me()) return
      await survey()
      if (ticket.user === me() && (kept.get(name)?.order ?? -1) < ticket.order) await remove(name)
    },

    /**
     * Wait for it before something is sent: what it changes is not there any more then.
     * Call what it resolves to with the answer, or with null when none came: without a
     * certain one that ledger is not kept until it turns out to be recorded. When the app is
     * ended, only what has a form is still known (`forms`).
     */
    async begins(name: string, args: unknown[]): Promise<(reply: object | null) => void> {
      const number = numberOf(name, args)
      const settle = (reply: object | null) => {
        if (!isRecorded(name, reply)) return
        for (const sent of [unsure, unsureBefore]) {
          const about = sent.get(number)
          // Once more: a file that could not be erased must not be seen again now that nothing else stands in its way.
          if (sent.delete(number)) void remove(about ?? undefined)
        }
      }
      if (HARMLESS.has(name)) return settle
      const ledger = idIn(ONE_LEDGER.get(name)?.(args))
      sending++
      await within(LIMIT_MS, remove(ledger ?? undefined), undefined)
      return reply => {
        sending--
        round++
        if (isUnsure(reply)) unsure.set(number, ledger)
        else settle(reply)
      }
    },

    /** Everything is asked once more after the files were read: that takes time, and somebody else may be signed in by then. */
    async open(path: string): Promise<Found> {
      const name = fileOf(dataOf(path))
      if (!name || mayStillChange(name)) return null
      const mine = round
      const known = await survey()
      if (known !== 'known') return known === 'locked' ? 'locked' : null
      let list: string | undefined, file: string | undefined
      try {
        list = await files.read(LIST)
        file = name === LIST ? list : await files.read(name)
      } catch { return me() ? 'locked' : null }
      if (mine !== round) return null
      const [trips, one] = [counted(list), counted(file)]
      if (!trips || !one || trips.mark !== mark || one.mark !== mark || !readPage('/trips', trips.result)) return null
      if (name !== LIST && !idsIn(trips.result).has(name)) return null
      const page = readPage(path, one.result)
      return page && { page, at: one.at }
    },

    /** Whether there is anything, so that it has to be checked against the list. Removes what is too old. */
    any: async (): Promise<boolean> => await survey() === 'known' && kept.size > 0,
    /** Without the list no ledger is shown. */
    needsList: () => surveyed && kept.size > 0 && !kept.has(LIST),
  }
}
export type Keeping = ReturnType<typeof createKeeping>
